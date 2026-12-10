package stalwart

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/rivertype"

	"github.com/useopendesk/opendesk/internal/auth"
	"github.com/useopendesk/opendesk/internal/config"
	"github.com/useopendesk/opendesk/internal/crypto"
	"github.com/useopendesk/opendesk/internal/db"
	"github.com/useopendesk/opendesk/internal/deps"
	"github.com/useopendesk/opendesk/internal/events"
	"github.com/useopendesk/opendesk/internal/ids"
	"github.com/useopendesk/opendesk/internal/jobs"
)

func clientFromDeps(d *deps.Deps) *Client {
	if d == nil || d.Cfg == nil || !d.Cfg.StalwartEnabled() {
		return nil
	}
	return NewClient(Config{
		URL:       d.Cfg.StalwartURL,
		AdminUser: d.Cfg.StalwartAdminUser,
		Password:  d.Cfg.StalwartAdminPassword,
		DomainID:  d.Cfg.StalwartDomainID,
		Domain:    d.Cfg.StalwartDomain,
	})
}

func isDomainEmail(cfg *config.Config, emailAddr string) bool {
	if cfg == nil || cfg.StalwartDomain == "" {
		return false
	}
	return strings.HasSuffix(strings.ToLower(strings.TrimSpace(emailAddr)), "@"+cfg.StalwartDomain)
}

type collabCreds struct {
	Password     string `json:"password,omitempty"`
	SMTPPassword string `json:"smtp_password,omitempty"`
}

type mailboxCreds struct {
	Password     string `json:"password,omitempty"`
	SMTPPassword string `json:"smtp_password,omitempty"`
}

type imapServerConfig struct {
	IMAPHost     string `json:"imap_host,omitempty"`
	IMAPPort     int    `json:"imap_port,omitempty"`
	IMAPTLS      string `json:"imap_tls,omitempty"`
	IMAPUsername string `json:"imap_username,omitempty"`
	SMTPHost     string `json:"smtp_host,omitempty"`
	SMTPPort     int    `json:"smtp_port,omitempty"`
	SMTPTLS      string `json:"smtp_tls,omitempty"`
	SMTPUsername string `json:"smtp_username,omitempty"`
}

func buildServerConfig(cfg *config.Config, emailAddr string) imapServerConfig {
	imapPort := cfg.StalwartIMAPPort
	if imapPort <= 0 {
		imapPort = 993
	}
	smtpPort := cfg.StalwartSMTPPort
	if smtpPort <= 0 {
		smtpPort = 465
	}
	return imapServerConfig{
		IMAPHost:     cfg.StalwartMailHost,
		IMAPPort:     imapPort,
		IMAPTLS:      "tls",
		IMAPUsername: emailAddr,
		SMTPHost:     cfg.StalwartMailHost,
		SMTPPort:     smtpPort,
		SMTPTLS:      "tls",
		SMTPUsername: emailAddr,
	}
}

func collabSyncOpts() *river.InsertOpts {
	return &river.InsertOpts{
		Queue:       jobs.QueueEmail,
		MaxAttempts: 3,
		UniqueOpts: river.UniqueOpts{
			ByArgs: true,
			ByState: []rivertype.JobState{
				rivertype.JobStateAvailable,
				rivertype.JobStatePending,
				rivertype.JobStateRetryable,
				rivertype.JobStateRunning,
				rivertype.JobStateScheduled,
			},
		},
	}
}

func mailboxSyncOpts() *river.InsertOpts {
	return &river.InsertOpts{
		Queue:       jobs.QueueEmail,
		MaxAttempts: 3,
		UniqueOpts: river.UniqueOpts{
			ByArgs:  true,
			ByQueue: true,
			ByState: []rivertype.JobState{
				rivertype.JobStateAvailable,
				rivertype.JobStatePending,
				rivertype.JobStateRetryable,
				rivertype.JobStateRunning,
				rivertype.JobStateScheduled,
			},
		},
	}
}

// SyncPasswordForUser synchronizes a PerfNext Desk user's new password into their matching
// Stalwart mailbox (if one exists under STALWART_DOMAIN) and linked IMAP/SMTP credentials.
func SyncPasswordForUser(ctx context.Context, d *deps.Deps, userID uuid.UUID, newPassword string) error {
	if d == nil || d.Cfg == nil || !d.Cfg.StalwartEnabled() || newPassword == "" {
		return nil
	}
	var emailAddr string
	err := d.DB.Pool.QueryRow(ctx, `SELECT email FROM users WHERE id = $1`, userID).Scan(&emailAddr)
	if err != nil {
		if db.IsNotFound(err) {
			return nil
		}
		return err
	}
	return SyncPasswordForEmail(ctx, d, emailAddr, newPassword)
}

// SyncPasswordForEmail updates the Stalwart mailbox password (if found) and refreshes any
// linked collab_accounts and mailboxes IMAP/SMTP secrets for emailAddr.
func SyncPasswordForEmail(ctx context.Context, d *deps.Deps, emailAddr, newPassword string) error {
	c := clientFromDeps(d)
	if c == nil || newPassword == "" || !isDomainEmail(d.Cfg, emailAddr) {
		return nil
	}
	addr := strings.ToLower(strings.TrimSpace(emailAddr))
	acc, err := c.FindByEmail(ctx, addr)
	if err != nil {
		return err
	}
	if acc != nil {
		if err := c.SetPassword(ctx, acc.ID, newPassword); err != nil {
			return err
		}
	}
	return refreshStoredCredentials(ctx, d, addr, newPassword)
}

func refreshStoredCredentials(ctx context.Context, d *deps.Deps, emailAddr, newPassword string) error {
	collabSealed, err := d.Box.SealJSON(collabCreds{Password: newPassword})
	if err != nil {
		return err
	}
	mailboxSealed, err := d.Box.SealJSON(mailboxCreds{Password: newPassword, SMTPPassword: newPassword})
	if err != nil {
		return err
	}

	return d.DB.Tx(ctx, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `UPDATE collab_accounts
			SET credentials_enc = $2, reconnect = false, last_error = '', sync_failures = 0,
				next_sync_at = NULL, status = 'syncing', updated_at = now()
			WHERE lower(email) = $1 AND provider = 'imap'
			RETURNING id`, emailAddr, collabSealed)
		if err != nil {
			return err
		}
		var collabIDs []uuid.UUID
		for rows.Next() {
			var id uuid.UUID
			if err := rows.Scan(&id); err != nil {
				rows.Close()
				return err
			}
			collabIDs = append(collabIDs, id)
		}
		if err := rows.Err(); err != nil {
			return err
		}
		rows.Close()

		for _, id := range collabIDs {
			if d.Jobs != nil {
				if _, err := d.Jobs.InsertTx(ctx, tx, jobs.CollabSyncArgs{AccountID: id}, collabSyncOpts()); err != nil {
					return err
				}
			}
		}

		mRows, err := tx.Query(ctx, `UPDATE mailboxes
			SET credentials_enc = $2, last_error = '', sync_failures = 0, next_sync_at = NULL, updated_at = now()
			WHERE lower(email) = $1 AND inbound_kind = 'imap'
			RETURNING id, status`, emailAddr, mailboxSealed)
		if err != nil {
			return err
		}
		var mbxIDs []uuid.UUID
		for mRows.Next() {
			var id uuid.UUID
			var status string
			if err := mRows.Scan(&id, &status); err != nil {
				mRows.Close()
				return err
			}
			if status == "active" {
				mbxIDs = append(mbxIDs, id)
			}
		}
		if err := mRows.Err(); err != nil {
			return err
		}
		mRows.Close()

		for _, id := range mbxIDs {
			if d.Jobs != nil {
				if _, err := d.Jobs.InsertTx(ctx, tx, jobs.SyncMailboxArgs{MailboxID: id}, mailboxSyncOpts()); err != nil {
					return err
				}
			}
		}
		return nil
	})
}

func linkPrivateCollabTx(ctx context.Context, tx pgx.Tx, d *deps.Deps, wid, ownerID uuid.UUID, emailAddr, displayName, password string) (uuid.UUID, error) {
	if password == "" {
		return uuid.Nil, errors.New("password is required to link private inbox")
	}
	sealed, err := d.Box.SealJSON(collabCreds{Password: password})
	if err != nil {
		return uuid.Nil, err
	}
	cfgJSON, err := json.Marshal(buildServerConfig(d.Cfg, emailAddr))
	if err != nil {
		return uuid.Nil, err
	}
	if strings.TrimSpace(displayName) == "" {
		displayName = emailAddr
	}

	var id uuid.UUID
	err = tx.QueryRow(ctx, `SELECT id FROM collab_accounts WHERE workspace_id = $1 AND lower(email) = $2 FOR UPDATE`,
		wid, emailAddr).Scan(&id)
	if err != nil && !db.IsNotFound(err) {
		return uuid.Nil, err
	}
	if id != uuid.Nil {
		_, err = tx.Exec(ctx, `UPDATE collab_accounts
			SET owner_id = $2, provider = 'imap', name = $3, display_name = $4, visibility = 'private',
				config = $5, credentials_enc = $6, status = 'syncing', reconnect = false,
				last_error = '', sync_failures = 0, next_sync_at = NULL, updated_at = now()
			WHERE id = $1`, id, ownerID, emailAddr, displayName, cfgJSON, sealed)
		if err != nil {
			return uuid.Nil, err
		}
	} else {
		id = ids.New()
		_, err = tx.Exec(ctx, `INSERT INTO collab_accounts
			(id, workspace_id, owner_id, provider, email, name, display_name, visibility, config, credentials_enc, status)
			VALUES ($1, $2, $3, 'imap', $4, $5, $6, 'private', $7, $8, 'syncing')`,
			id, wid, ownerID, emailAddr, emailAddr, displayName, cfgJSON, sealed)
		if err != nil {
			return uuid.Nil, err
		}
	}

	_, err = events.Publish(ctx, tx, events.Event{
		WorkspaceID: wid,
		Type:        "collab.accounts",
		Data:        map[string]any{"account_id": id},
	})
	if err != nil {
		return uuid.Nil, err
	}
	if d.Jobs != nil {
		if _, err := d.Jobs.InsertTx(ctx, tx, jobs.CollabSyncArgs{AccountID: id}, collabSyncOpts()); err != nil {
			return uuid.Nil, err
		}
	}
	return id, nil
}

func linkSupportMailboxTx(ctx context.Context, tx pgx.Tx, d *deps.Deps, wid uuid.UUID, emailAddr, displayName, password string) (uuid.UUID, error) {
	if password == "" {
		return uuid.Nil, errors.New("password is required to link support mailbox")
	}
	sealed, err := d.Box.SealJSON(mailboxCreds{Password: password, SMTPPassword: password})
	if err != nil {
		return uuid.Nil, err
	}
	cfgJSON, err := json.Marshal(buildServerConfig(d.Cfg, emailAddr))
	if err != nil {
		return uuid.Nil, err
	}
	if strings.TrimSpace(displayName) == "" {
		displayName = emailAddr
	}

	var id uuid.UUID
	err = tx.QueryRow(ctx, `SELECT id FROM mailboxes WHERE workspace_id = $1 AND lower(email) = $2 FOR UPDATE`,
		wid, emailAddr).Scan(&id)
	if err != nil && !db.IsNotFound(err) {
		return uuid.Nil, err
	}
	if id != uuid.Nil {
		_, err = tx.Exec(ctx, `UPDATE mailboxes
			SET name = $2, display_name = $3, inbound_kind = 'imap', outbound_kind = 'smtp',
				config = $4, credentials_enc = $5, status = 'active', last_error = '',
				sync_failures = 0, next_sync_at = NULL, updated_at = now()
			WHERE id = $1`, id, displayName, displayName, cfgJSON, sealed)
		if err != nil {
			return uuid.Nil, err
		}
	} else {
		var brandID uuid.UUID
		if err := tx.QueryRow(ctx, `SELECT id FROM brands WHERE workspace_id = $1 ORDER BY is_default DESC, position ASC LIMIT 1`, wid).Scan(&brandID); err != nil {
			return uuid.Nil, fmt.Errorf("default brand lookup: %w", err)
		}
		id = ids.New()
		fwdToken := "perfnext-" + crypto.RandomString(8)
		_, err = tx.Exec(ctx, `INSERT INTO mailboxes
			(id, workspace_id, name, email, display_name, inbound_kind, forwarding_token, outbound_kind,
			 config, credentials_enc, status, brand_id, from_name_format)
			VALUES ($1, $2, $3, $4, $5, 'imap', $6, 'smtp', $7, $8, 'active', $9, '{agent} at {mailbox}')`,
			id, wid, displayName, emailAddr, displayName, fwdToken, cfgJSON, sealed, brandID)
		if err != nil {
			return uuid.Nil, err
		}
	}
	if d.Jobs != nil {
		if _, err := d.Jobs.InsertTx(ctx, tx, jobs.SyncMailboxArgs{MailboxID: id}, mailboxSyncOpts()); err != nil {
			return uuid.Nil, err
		}
	}
	return id, nil
}

func ensureDeskUserTx(ctx context.Context, tx pgx.Tx, wid uuid.UUID, emailAddr, displayName, password, role string, syncPassword bool) (uuid.UUID, bool, error) {
	if role != "admin" && role != "agent" && role != "viewer" {
		role = "agent"
	}
	name := strings.TrimSpace(displayName)
	if name == "" {
		name = strings.Split(emailAddr, "@")[0]
	}

	var uid uuid.UUID
	var created bool
	err := tx.QueryRow(ctx, `SELECT id FROM users WHERE lower(email) = $1`, emailAddr).Scan(&uid)
	if err != nil && !db.IsNotFound(err) {
		return uuid.Nil, false, err
	}
	if uid == uuid.Nil {
		hash, err := auth.HashPassword(password)
		if err != nil {
			return uuid.Nil, false, err
		}
		uid = ids.New()
		created = true
		_, err = tx.Exec(ctx, `INSERT INTO users (id, email, name, password_hash, email_verified_at)
			VALUES ($1, $2, $3, $4, now())`, uid, emailAddr, name, hash)
		if err != nil {
			return uuid.Nil, false, err
		}
	} else if syncPassword && password != "" {
		hash, err := auth.HashPassword(password)
		if err != nil {
			return uuid.Nil, false, err
		}
		if _, err := tx.Exec(ctx, `UPDATE users SET password_hash = $2, password_expires_at = NULL, updated_at = now() WHERE id = $1`, uid, hash); err != nil {
			return uuid.Nil, false, err
		}
	}

	_, err = tx.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role)
		VALUES ($1, $2, $3)
		ON CONFLICT (workspace_id, user_id) DO NOTHING`, wid, uid, role)
	if err != nil {
		return uuid.Nil, false, err
	}
	return uid, created, nil
}
