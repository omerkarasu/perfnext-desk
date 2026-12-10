package stalwart

import (
	"context"
	"errors"
	"net/http"
	"regexp"
	"strings"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/riverqueue/river"

	"github.com/useopendesk/opendesk/internal/audit"
	"github.com/useopendesk/opendesk/internal/auth"
	"github.com/useopendesk/opendesk/internal/db"
	"github.com/useopendesk/opendesk/internal/deps"
	"github.com/useopendesk/opendesk/internal/events"
	"github.com/useopendesk/opendesk/internal/httpx"
	"github.com/useopendesk/opendesk/internal/ids"
)

var validLocalPart = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,62}$`)

type Status struct {
	Enabled  bool   `json:"enabled"`
	Domain   string `json:"domain"`
	MailHost string `json:"mail_host"`
	IMAPPort int    `json:"imap_port"`
	SMTPPort int    `json:"smtp_port"`
}

type MailboxItem struct {
	ID            string `json:"id"`
	LocalPart     string `json:"local_part"`
	Email         string `json:"email"`
	DisplayName   string `json:"display_name"`
	Enabled       bool   `json:"enabled"`
	HasPassword   bool   `json:"has_password"`
	UsedDiskBytes int64  `json:"used_disk_bytes"`
	CreatedAt     string `json:"created_at"`

	DeskUserID   *uuid.UUID `json:"desk_user_id"`
	DeskUserName string     `json:"desk_user_name"`
	DeskRole     string     `json:"desk_role"`

	CollabAccountID  *uuid.UUID `json:"collab_account_id"`
	CollabOwnerID    *uuid.UUID `json:"collab_owner_id"`
	CollabVisibility string     `json:"collab_visibility"`
	CollabStatus     string     `json:"collab_status"`

	SupportMailboxID *uuid.UUID `json:"support_mailbox_id"`
	SupportStatus    string     `json:"support_status"`
}

type createMailboxInput struct {
	Body struct {
		LocalPart      string     `json:"local_part" minLength:"1" maxLength:"63"`
		DisplayName    string     `json:"display_name,omitempty" maxLength:"120"`
		Password       string     `json:"password" minLength:"12" maxLength:"128"`
		CreateDeskUser bool       `json:"create_desk_user,omitempty"`
		DeskRole       string     `json:"desk_role,omitempty" enum:"admin,agent,viewer"`
		ConnectMode    string     `json:"connect_mode,omitempty" enum:"private_collab,support_mailbox,none"`
		OwnerUserID    *uuid.UUID `json:"owner_user_id,omitempty"`
	}
}

type updateMailboxInput struct {
	ID   string `path:"id"`
	Body struct {
		DisplayName      *string    `json:"display_name,omitempty" maxLength:"120"`
		Enabled          *bool      `json:"enabled,omitempty"`
		Password         *string    `json:"password,omitempty" minLength:"12" maxLength:"128"`
		SyncDeskPassword *bool      `json:"sync_desk_password,omitempty"`
		ConnectMode      *string    `json:"connect_mode,omitempty" enum:"private_collab,support_mailbox,none"`
		OwnerUserID      *uuid.UUID `json:"owner_user_id,omitempty"`
	}
}

type deleteMailboxInput struct {
	ID         string `path:"id"`
	Disconnect bool   `query:"disconnect"`
}

// Register mounts the Stalwart mail server management routes under /v1/stalwart.
func Register(d *deps.Deps, api huma.API, _ chi.Router) {
	tags := []string{"Mail Server"}

	huma.Register(api, huma.Operation{
		OperationID: "get-stalwart-status",
		Method:      http.MethodGet,
		Path:        "/v1/stalwart/status",
		Summary:     "Stalwart mail server configuration status",
		Tags:        tags,
	}, func(ctx context.Context, _ *struct{}) (*struct{ Body Status }, error) {
		if _, err := auth.RequireWorkspace(ctx, auth.RoleViewer, auth.ScopeSettingsRead); err != nil {
			return nil, httpx.Wrap(err)
		}
		cfg := d.Cfg
		return &struct{ Body Status }{Body: Status{
			Enabled:  cfg.StalwartEnabled(),
			Domain:   cfg.StalwartDomain,
			MailHost: cfg.StalwartMailHost,
			IMAPPort: cfg.StalwartIMAPPort,
			SMTPPort: cfg.StalwartSMTPPort,
		}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-stalwart-mailboxes",
		Method:      http.MethodGet,
		Path:        "/v1/stalwart/mailboxes",
		Summary:     "List mailboxes in Stalwart for this domain",
		Tags:        tags,
	}, func(ctx context.Context, _ *struct{}) (*struct{ Body []MailboxItem }, error) {
		p, err := auth.RequireWorkspace(ctx, auth.RoleAdmin, auth.ScopeSettingsRead)
		if err != nil {
			return nil, httpx.Wrap(err)
		}
		c := clientFromDeps(d)
		if c == nil {
			return nil, httpx.E(503, "stalwart_not_configured", "Stalwart management is not configured on this instance.")
		}
		accounts, err := c.ListAccounts(ctx)
		if err != nil {
			d.Log.Error("stalwart list accounts", "err", err)
			return nil, httpx.E(502, "stalwart_unavailable", "Could not reach Stalwart mail server.")
		}
		items, err := enrichAccounts(ctx, d, p.WorkspaceID, accounts)
		if err != nil {
			return nil, httpx.Wrap(err)
		}
		return &struct{ Body []MailboxItem }{Body: items}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-stalwart-mailbox",
		Method:        http.MethodPost,
		Path:          "/v1/stalwart/mailboxes",
		Summary:       "Create a mailbox in Stalwart and optionally provision PerfNext Desk access and inbox links",
		Tags:          tags,
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *createMailboxInput) (*struct{ Body MailboxItem }, error) {
		p, err := auth.RequireWorkspace(ctx, auth.RoleAdmin, auth.ScopeSettingsWrite)
		if err != nil {
			return nil, httpx.Wrap(err)
		}
		c := clientFromDeps(d)
		if c == nil {
			return nil, httpx.E(503, "stalwart_not_configured", "Stalwart management is not configured on this instance.")
		}

		localPart := strings.ToLower(strings.TrimSpace(in.Body.LocalPart))
		if i := strings.IndexByte(localPart, '@'); i >= 0 {
			localPart = localPart[:i]
		}
		if !validLocalPart.MatchString(localPart) {
			return nil, httpx.Validation("Local part must use lowercase letters, digits, dots, hyphens, or underscores.")
		}
		if err := auth.CheckPassword(in.Body.Password); err != nil {
			return nil, httpx.Wrap(err)
		}
		emailAddr := localPart + "@" + d.Cfg.StalwartDomain
		if strings.EqualFold(emailAddr, d.Cfg.StalwartAdminUser) {
			return nil, httpx.Validation("This address is reserved for the mail server directory service.")
		}

		displayName := strings.TrimSpace(in.Body.DisplayName)
		if displayName == "" {
			displayName = localPart
		}

		acc, err := c.CreateAccount(ctx, localPart, displayName, in.Body.Password)
		if err != nil {
			if errors.Is(err, ErrAlreadyExists) {
				return nil, httpx.E(409, "already_exists", "A mailbox with that address already exists in Stalwart.")
			}
			d.Log.Error("stalwart create account", "email", emailAddr, "err", err)
			return nil, httpx.E(502, "stalwart_error", err.Error())
		}

		mode := in.Body.ConnectMode
		if mode == "" {
			mode = "none"
		}
		role := in.Body.DeskRole
		if role == "" {
			role = "agent"
		}

		err = d.DB.Tx(ctx, func(tx pgx.Tx) error {
			var ownerID uuid.UUID
			if in.Body.OwnerUserID != nil && *in.Body.OwnerUserID != uuid.Nil {
				ownerID = *in.Body.OwnerUserID
			}
			if in.Body.CreateDeskUser {
				uid, _, err := ensureDeskUserTx(ctx, tx, p.WorkspaceID, emailAddr, displayName, in.Body.Password, role, true)
				if err != nil {
					return err
				}
				if ownerID == uuid.Nil {
					ownerID = uid
				}
			}
			switch mode {
			case "private_collab":
				if ownerID == uuid.Nil {
					var existingUID uuid.UUID
					if qErr := tx.QueryRow(ctx, `SELECT id FROM users WHERE lower(email) = $1`, emailAddr).Scan(&existingUID); qErr == nil {
						ownerID = existingUID
					} else {
						ownerID = p.UserID
					}
				}
				if _, err := linkPrivateCollabTx(ctx, tx, d, p.WorkspaceID, ownerID, emailAddr, displayName, in.Body.Password); err != nil {
					return err
				}
			case "support_mailbox":
				if _, err := linkSupportMailboxTx(ctx, tx, d, p.WorkspaceID, emailAddr, displayName, in.Body.Password); err != nil {
					return err
				}
			}
			return audit.Log(ctx, tx, p, p.WorkspaceID, "stalwart.mailbox_created", "stalwart_mailbox", nil, map[string]any{
				"email": emailAddr, "create_desk_user": in.Body.CreateDeskUser, "connect_mode": mode,
			})
		})
		if err != nil {
			// Best-effort cleanup of newly created Stalwart mailbox if Desk DB provisioning failed.
			_ = c.DeleteAccount(context.Background(), acc.ID)
			return nil, httpx.Wrap(err)
		}

		items, err := enrichAccounts(ctx, d, p.WorkspaceID, []Account{*acc})
		if err != nil {
			return nil, httpx.Wrap(err)
		}
		return &struct{ Body MailboxItem }{Body: items[0]}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-stalwart-mailbox",
		Method:      http.MethodPatch,
		Path:        "/v1/stalwart/mailboxes/{id}",
		Summary:     "Update a Stalwart mailbox (status, password, display name, or Desk link)",
		Tags:        tags,
	}, func(ctx context.Context, in *updateMailboxInput) (*struct{ Body MailboxItem }, error) {
		p, err := auth.RequireWorkspace(ctx, auth.RoleAdmin, auth.ScopeSettingsWrite)
		if err != nil {
			return nil, httpx.Wrap(err)
		}
		c := clientFromDeps(d)
		if c == nil {
			return nil, httpx.E(503, "stalwart_not_configured", "Stalwart management is not configured on this instance.")
		}
		acc, err := c.GetAccount(ctx, in.ID)
		if err != nil {
			if errors.Is(err, ErrNotFound) {
				return nil, httpx.NotFound("Mailbox")
			}
			return nil, httpx.E(502, "stalwart_unavailable", err.Error())
		}

		b := in.Body
		if b.Password != nil {
			if err := auth.CheckPassword(*b.Password); err != nil {
				return nil, httpx.Wrap(err)
			}
		}
		if b.DisplayName != nil {
			if err := c.UpdateDescription(ctx, acc.ID, *b.DisplayName); err != nil {
				return nil, httpx.E(502, "stalwart_error", err.Error())
			}
		}
		if b.Enabled != nil {
			if err := c.SetEnabled(ctx, acc.ID, *b.Enabled); err != nil {
				return nil, httpx.E(502, "stalwart_error", err.Error())
			}
		}
		if b.Password != nil {
			if err := c.SetPassword(ctx, acc.ID, *b.Password); err != nil {
				return nil, httpx.E(502, "stalwart_error", err.Error())
			}
		}

		syncDesk := true
		if b.SyncDeskPassword != nil {
			syncDesk = *b.SyncDeskPassword
		}

		if err := d.DB.Tx(ctx, func(tx pgx.Tx) error {
			if b.Password != nil && syncDesk {
				var uid uuid.UUID
				qErr := tx.QueryRow(ctx, `SELECT id FROM users WHERE lower(email) = $1`, acc.EmailAddress).Scan(&uid)
				if qErr == nil && uid != uuid.Nil {
					hash, err := auth.HashPassword(*b.Password)
					if err != nil {
						return err
					}
					if _, err := tx.Exec(ctx, `UPDATE users SET password_hash = $2, password_expires_at = NULL, updated_at = now() WHERE id = $1`, uid, hash); err != nil {
						return err
					}
				}
			}

			if b.Enabled != nil {
				if !*b.Enabled {
					if _, err := tx.Exec(ctx, `UPDATE mailboxes SET status = 'disabled', updated_at = now()
						WHERE workspace_id = $1 AND lower(email) = $2`, p.WorkspaceID, acc.EmailAddress); err != nil {
						return err
					}
					if _, err := tx.Exec(ctx, `UPDATE collab_accounts SET status = 'error', reconnect = true, last_error = 'Mailbox disabled in Stalwart', updated_at = now()
						WHERE workspace_id = $1 AND lower(email) = $2 AND provider = 'imap'`, p.WorkspaceID, acc.EmailAddress); err != nil {
						return err
					}
				} else {
					mRows, err := tx.Query(ctx, `UPDATE mailboxes SET status = 'active', last_error = '', sync_failures = 0, next_sync_at = NULL, updated_at = now()
						WHERE workspace_id = $1 AND lower(email) = $2 AND inbound_kind = 'imap' RETURNING id`, p.WorkspaceID, acc.EmailAddress)
					if err != nil {
						return err
					}
					var mIDs []uuid.UUID
					for mRows.Next() {
						var id uuid.UUID
						if err := mRows.Scan(&id); err != nil {
							mRows.Close()
							return err
						}
						mIDs = append(mIDs, id)
					}
					mRows.Close()
					for _, id := range mIDs {
						if d.Jobs != nil {
							if _, err := d.Jobs.InsertTx(ctx, tx, jobs.SyncMailboxArgs{MailboxID: id}, mailboxSyncOpts()); err != nil {
								return err
							}
						}
					}

					cRows, err := tx.Query(ctx, `UPDATE collab_accounts SET status = 'syncing', reconnect = false, last_error = '', sync_failures = 0, next_sync_at = NULL, updated_at = now()
						WHERE workspace_id = $1 AND lower(email) = $2 AND provider = 'imap' RETURNING id`, p.WorkspaceID, acc.EmailAddress)
					if err != nil {
						return err
					}
					var cIDs []uuid.UUID
					for cRows.Next() {
						var id uuid.UUID
						if err := cRows.Scan(&id); err != nil {
							cRows.Close()
							return err
						}
						cIDs = append(cIDs, id)
					}
					cRows.Close()
					for _, id := range cIDs {
						if d.Jobs != nil {
							if _, err := d.Jobs.InsertTx(ctx, tx, jobs.CollabSyncArgs{AccountID: id}, collabSyncOpts()); err != nil {
								return err
							}
						}
					}
				}
			}

			if b.ConnectMode != nil {
				display := acc.Description
				if b.DisplayName != nil && strings.TrimSpace(*b.DisplayName) != "" {
					display = strings.TrimSpace(*b.DisplayName)
				}
				switch *b.ConnectMode {
				case "none":
					if _, err := tx.Exec(ctx, `DELETE FROM collab_accounts WHERE workspace_id = $1 AND lower(email) = $2`, p.WorkspaceID, acc.EmailAddress); err != nil {
						return err
					}
					if _, err := tx.Exec(ctx, `DELETE FROM mailboxes WHERE workspace_id = $1 AND lower(email) = $2`, p.WorkspaceID, acc.EmailAddress); err != nil {
						return err
					}
					if _, err := events.Publish(ctx, tx, events.Event{WorkspaceID: p.WorkspaceID, Type: "collab.accounts"}); err != nil {
						return err
					}
				case "private_collab":
					if b.Password == nil || *b.Password == "" {
						return httpx.Validation("Enter the mailbox password to connect its private inbox.")
					}
					ownerID := p.UserID
					if b.OwnerUserID != nil && *b.OwnerUserID != uuid.Nil {
						ownerID = *b.OwnerUserID
					} else {
						var existingUID uuid.UUID
						if qErr := tx.QueryRow(ctx, `SELECT id FROM users WHERE lower(email) = $1`, acc.EmailAddress).Scan(&existingUID); qErr == nil {
							ownerID = existingUID
						}
					}
					if _, err := linkPrivateCollabTx(ctx, tx, d, p.WorkspaceID, ownerID, acc.EmailAddress, display, *b.Password); err != nil {
						return err
					}
				case "support_mailbox":
					if b.Password == nil || *b.Password == "" {
						return httpx.Validation("Enter the mailbox password to connect it as a support queue.")
					}
					if _, err := linkSupportMailboxTx(ctx, tx, d, p.WorkspaceID, acc.EmailAddress, display, *b.Password); err != nil {
						return err
					}
				}
			}

			return audit.Log(ctx, tx, p, p.WorkspaceID, "stalwart.mailbox_updated", "stalwart_mailbox", nil, map[string]any{
				"email":            acc.EmailAddress,
				"password_changed": b.Password != nil,
				"enabled":          b.Enabled,
				"connect_mode":     b.ConnectMode,
			})
		}); err != nil {
			return nil, httpx.Wrap(err)
		}

		if b.Password != nil {
			if err := refreshStoredCredentials(ctx, d, acc.EmailAddress, *b.Password); err != nil {
				return nil, httpx.Wrap(err)
			}
		}

		updated, err := c.GetAccount(ctx, acc.ID)
		if err != nil {
			return nil, httpx.Wrap(err)
		}
		items, err := enrichAccounts(ctx, d, p.WorkspaceID, []Account{*updated})
		if err != nil {
			return nil, httpx.Wrap(err)
		}
		return &struct{ Body MailboxItem }{Body: items[0]}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "delete-stalwart-mailbox",
		Method:        http.MethodDelete,
		Path:          "/v1/stalwart/mailboxes/{id}",
		Summary:       "Delete a Stalwart mailbox",
		Tags:          tags,
		DefaultStatus: http.StatusNoContent,
	}, func(ctx context.Context, in *deleteMailboxInput) (*struct{}, error) {
		p, err := auth.RequireWorkspace(ctx, auth.RoleAdmin, auth.ScopeSettingsWrite)
		if err != nil {
			return nil, httpx.Wrap(err)
		}
		c := clientFromDeps(d)
		if c == nil {
			return nil, httpx.E(503, "stalwart_not_configured", "Stalwart management is not configured on this instance.")
		}
		acc, err := c.GetAccount(ctx, in.ID)
		if err != nil {
			if errors.Is(err, ErrNotFound) {
				return nil, httpx.NotFound("Mailbox")
			}
			return nil, httpx.E(502, "stalwart_unavailable", err.Error())
		}

		var callerEmail string
		if err := d.DB.Pool.QueryRow(ctx, `SELECT email FROM users WHERE id = $1`, p.UserID).Scan(&callerEmail); err == nil {
			if strings.EqualFold(callerEmail, acc.EmailAddress) {
				return nil, httpx.E(409, "cannot_delete_self", "You cannot delete the mailbox for your own signed-in account.")
			}
		}

		if err := c.DeleteAccount(ctx, acc.ID); err != nil {
			return nil, httpx.E(502, "stalwart_error", err.Error())
		}

		err = d.DB.Tx(ctx, func(tx pgx.Tx) error {
			if in.Disconnect {
				if _, err := tx.Exec(ctx, `DELETE FROM collab_accounts WHERE workspace_id = $1 AND lower(email) = $2`, p.WorkspaceID, acc.EmailAddress); err != nil {
					return err
				}
				if _, err := tx.Exec(ctx, `DELETE FROM mailboxes WHERE workspace_id = $1 AND lower(email) = $2`, p.WorkspaceID, acc.EmailAddress); err != nil {
					return err
				}
				if _, err := events.Publish(ctx, tx, events.Event{WorkspaceID: p.WorkspaceID, Type: "collab.accounts"}); err != nil {
					return err
				}
			}
			return audit.Log(ctx, tx, p, p.WorkspaceID, "stalwart.mailbox_deleted", "stalwart_mailbox", nil, map[string]any{
				"email": acc.EmailAddress, "disconnect": in.Disconnect,
			})
		})
		if err != nil {
			return nil, httpx.Wrap(err)
		}
		return nil, nil
	})
}

// RegisterWorkers registers no River workers; Stalwart sync reuses collab/email workers.
func RegisterWorkers(*deps.Deps, *river.Workers) {}

// Periodic returns nil; no periodic jobs are owned by stalwart.
func Periodic(*deps.Deps) []*river.PeriodicJob { return nil }

// Background returns immediately; no background loops are owned by stalwart.
func Background(context.Context, *deps.Deps) {}

func enrichAccounts(ctx context.Context, d *deps.Deps, wid uuid.UUID, accounts []Account) ([]MailboxItem, error) {
	items := make([]MailboxItem, len(accounts))
	for i, a := range accounts {
		items[i] = MailboxItem{
			ID:            a.ID,
			LocalPart:     a.Name,
			Email:         a.EmailAddress,
			DisplayName:   a.Description,
			Enabled:       a.Enabled,
			HasPassword:   a.HasPassword,
			UsedDiskBytes: a.UsedDiskBytes,
			CreatedAt:     a.CreatedAt,
		}
	}
	if len(items) == 0 {
		return items, nil
	}

	byEmail := make(map[string]*MailboxItem, len(items))
	emails := make([]string, len(items))
	for i := range items {
		byEmail[items[i].Email] = &items[i]
		emails[i] = items[i].Email
	}

	// Join workspace Desk users
	uRows, err := d.DB.Pool.Query(ctx, `
		SELECT lower(u.email), u.id, u.name, COALESCE(m.role, '')
		FROM users u
		LEFT JOIN members m ON m.user_id = u.id AND m.workspace_id = $1
		WHERE lower(u.email) = ANY($2)`, wid, emails)
	if err != nil {
		return nil, err
	}
	for uRows.Next() {
		var em, uname, role string
		var uid uuid.UUID
		if err := uRows.Scan(&em, &uid, &uname, &role); err != nil {
			uRows.Close()
			return nil, err
		}
		if item, ok := byEmail[em]; ok {
			uCopy := uid
			item.DeskUserID = &uCopy
			item.DeskUserName = uname
			item.DeskRole = role
		}
	}
	uRows.Close()

	// Join private/shared collab accounts
	cRows, err := d.DB.Pool.Query(ctx, `
		SELECT lower(email), id, owner_id, visibility, status
		FROM collab_accounts
		WHERE workspace_id = $1 AND lower(email) = ANY($2)`, wid, emails)
	if err != nil {
		return nil, err
	}
	for cRows.Next() {
		var em, vis, st string
		var cid uuid.UUID
		var oid *uuid.UUID
		if err := cRows.Scan(&em, &cid, &oid, &vis, &st); err != nil {
			cRows.Close()
			return nil, err
		}
		if item, ok := byEmail[em]; ok {
			cCopy := cid
			item.CollabAccountID = &cCopy
			item.CollabOwnerID = oid
			item.CollabVisibility = vis
			item.CollabStatus = st
		}
	}
	cRows.Close()

	// Join workspace support mailboxes
	mRows, err := d.DB.Pool.Query(ctx, `
		SELECT lower(email), id, status
		FROM mailboxes
		WHERE workspace_id = $1 AND lower(email) = ANY($2)`, wid, emails)
	if err != nil {
		return nil, err
	}
	for mRows.Next() {
		var em, st string
		var mid uuid.UUID
		if err := mRows.Scan(&em, &mid, &st); err != nil {
			mRows.Close()
			return nil, err
		}
		if item, ok := byEmail[em]; ok {
			mCopy := mid
			item.SupportMailboxID = &mCopy
			item.SupportStatus = st
		}
	}
	mRows.Close()

	return items, nil
}
