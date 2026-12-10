// Package stalwart integrates PerfNext Desk with a Stalwart Mail server over its JMAP admin API.
package stalwart

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strings"
	"time"
)

var (
	// ErrNotConfigured is returned when STALWART_* settings are missing.
	ErrNotConfigured = errors.New("stalwart management is not configured")
	// ErrNotFound is returned when the requested account does not exist in the configured domain.
	ErrNotFound = errors.New("mailbox not found")
	// ErrAlreadyExists is returned when creating a mailbox whose address/name already exists in Stalwart.
	ErrAlreadyExists = errors.New("a mailbox with that address already exists")
)

// Client speaks Stalwart's JMAP admin extension (urn:stalwart:jmap) scoped to one DomainID.
type Client struct {
	baseURL   string
	username  string
	password  string
	domainID  string
	domain    string
	adminUser string
	http      *http.Client
}

// Config configures a domain-scoped Stalwart JMAP Client.
type Config struct {
	URL       string
	AdminUser string
	Password  string
	DomainID  string
	Domain    string
}

// NewClient constructs a Client from Config.
func NewClient(cfg Config) *Client {
	return &Client{
		baseURL:   strings.TrimRight(cfg.URL, "/"),
		username:  cfg.AdminUser,
		password:  cfg.Password,
		domainID:  cfg.DomainID,
		domain:    strings.ToLower(strings.TrimSpace(cfg.Domain)),
		adminUser: strings.ToLower(strings.TrimSpace(cfg.AdminUser)),
		http:      &http.Client{Timeout: 15 * time.Second},
	}
}

// Account is a Stalwart User mailbox in the configured domain.
type Account struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	DomainID      string `json:"domain_id"`
	EmailAddress  string `json:"email_address"`
	Description   string `json:"description"`
	Enabled       bool   `json:"enabled"`
	HasPassword   bool   `json:"has_password"`
	UsedDiskBytes int64  `json:"used_disk_bytes"`
	CreatedAt     string `json:"created_at"`
}

type rawCredential struct {
	Type      string  `json:"@type"`
	ExpiresAt *string `json:"expiresAt"`
}

type rawAccount struct {
	ID            string                   `json:"id"`
	Type          string                   `json:"@type"`
	Name          string                   `json:"name"`
	DomainID      string                   `json:"domainId"`
	EmailAddress  string                   `json:"emailAddress"`
	Description   string                   `json:"description"`
	UsedDiskQuota int64                    `json:"usedDiskQuota"`
	CreatedAt     string                   `json:"createdAt"`
	Credentials   map[string]rawCredential `json:"credentials"`
}

func (r rawAccount) toAccount() Account {
	enabled := false
	hasPassword := false
	if c, ok := r.Credentials["0"]; ok {
		hasPassword = true
		enabled = isCredActive(c)
	} else {
		for _, c := range r.Credentials {
			hasPassword = true
			if isCredActive(c) {
				enabled = true
				break
			}
		}
	}
	return Account{
		ID:            r.ID,
		Name:          r.Name,
		DomainID:      r.DomainID,
		EmailAddress:  strings.ToLower(r.EmailAddress),
		Description:   r.Description,
		Enabled:       enabled,
		HasPassword:   hasPassword,
		UsedDiskBytes: r.UsedDiskQuota,
		CreatedAt:     r.CreatedAt,
	}
}

func isCredActive(c rawCredential) bool {
	if c.ExpiresAt == nil || strings.TrimSpace(*c.ExpiresAt) == "" {
		return true
	}
	t, err := time.Parse(time.RFC3339, *c.ExpiresAt)
	if err != nil {
		return false
	}
	return t.After(time.Now())
}

func (c *Client) isManagedAccount(r rawAccount) bool {
	if r.DomainID != c.domainID {
		return false
	}
	if strings.ToLower(strings.TrimSpace(r.EmailAddress)) == c.adminUser ||
		strings.ToLower(strings.TrimSpace(r.Name)) == c.adminUser {
		return false
	}
	// Only manage User mailboxes (skip internal Tenant/Admin/Group accounts if any).
	if r.Type != "" && !strings.EqualFold(r.Type, "User") {
		return false
	}
	return true
}

type jmapRequest struct {
	Using       []string `json:"using"`
	MethodCalls [][]any  `json:"methodCalls"`
}

type jmapResponse struct {
	MethodResponses []json.RawMessage `json:"methodResponses"`
}

func (c *Client) call(ctx context.Context, calls [][]any) ([][]json.RawMessage, error) {
	if c.baseURL == "" || c.username == "" || c.password == "" || c.domainID == "" {
		return nil, ErrNotConfigured
	}
	body, err := json.Marshal(jmapRequest{
		Using:       []string{"urn:ietf:params:jmap:core", "urn:stalwart:jmap"},
		MethodCalls: calls,
	})
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+"/jmap/", bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.SetBasicAuth(c.username, c.password)
	req.Header.Set("Content-Type", "application/json")

	resp, err := c.http.Do(req)
	if err != nil {
		return nil, fmt.Errorf("stalwart request failed: %w", err)
	}
	defer resp.Body.Close()

	rawBody, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return nil, fmt.Errorf("read stalwart response: %w", err)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("stalwart jmap status %d", resp.StatusCode)
	}
	var jr jmapResponse
	if err := json.Unmarshal(rawBody, &jr); err != nil {
		return nil, fmt.Errorf("decode stalwart response: %w", err)
	}
	out := make([][]json.RawMessage, 0, len(jr.MethodResponses))
	for _, entry := range jr.MethodResponses {
		var tuple []json.RawMessage
		if err := json.Unmarshal(entry, &tuple); err != nil || len(tuple) < 2 {
			return nil, errors.New("malformed stalwart jmap methodResponse")
		}
		var method string
		if err := json.Unmarshal(tuple[0], &method); err == nil && method == "error" {
			var je struct {
				Type        string `json:"type"`
				Description string `json:"description"`
			}
			_ = json.Unmarshal(tuple[1], &je)
			return nil, fmt.Errorf("stalwart error %s: %s", je.Type, je.Description)
		}
		out = append(out, tuple)
	}
	return out, nil
}

// ListAccounts returns all User accounts inside the configured domain.
func (c *Client) ListAccounts(ctx context.Context) ([]Account, error) {
	tuples, err := c.call(ctx, [][]any{
		{"x:Account/query", map[string]any{"filter": map[string]any{"domainId": c.domainID}}, "q1"},
		{"x:Account/get", map[string]any{
			"#ids": map[string]any{"resultOf": "q1", "name": "x:Account/query", "path": "/ids"},
		}, "g1"},
	})
	if err != nil {
		return nil, err
	}
	if len(tuples) < 2 {
		return nil, errors.New("unexpected stalwart jmap response count")
	}
	var getRes struct {
		List []rawAccount `json:"list"`
	}
	if err := json.Unmarshal(tuples[1][1], &getRes); err != nil {
		return nil, err
	}
	out := make([]Account, 0, len(getRes.List))
	for _, r := range getRes.List {
		if !c.isManagedAccount(r) {
			continue
		}
		out = append(out, r.toAccount())
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].EmailAddress < out[j].EmailAddress
	})
	return out, nil
}

// GetAccount returns one managed account in the configured domain.
func (c *Client) GetAccount(ctx context.Context, id string) (*Account, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		return nil, ErrNotFound
	}
	tuples, err := c.call(ctx, [][]any{
		{"x:Account/get", map[string]any{"ids": []string{id}}, "g1"},
	})
	if err != nil {
		return nil, err
	}
	var getRes struct {
		List []rawAccount `json:"list"`
	}
	if err := json.Unmarshal(tuples[0][1], &getRes); err != nil {
		return nil, err
	}
	if len(getRes.List) == 0 || !c.isManagedAccount(getRes.List[0]) {
		return nil, ErrNotFound
	}
	acc := getRes.List[0].toAccount()
	return &acc, nil
}

// FindByEmail returns the managed account for emailAddr in the configured domain, or nil.
func (c *Client) FindByEmail(ctx context.Context, emailAddr string) (*Account, error) {
	target := strings.ToLower(strings.TrimSpace(emailAddr))
	if target == "" {
		return nil, nil
	}
	accounts, err := c.ListAccounts(ctx)
	if err != nil {
		return nil, err
	}
	for i := range accounts {
		if accounts[i].EmailAddress == target {
			return &accounts[i], nil
		}
	}
	return nil, nil
}

// CreateAccount creates a User mailbox in Stalwart under DomainID.
func (c *Client) CreateAccount(ctx context.Context, localPart, description, password string) (*Account, error) {
	localPart = strings.ToLower(strings.TrimSpace(localPart))
	payload := map[string]any{
		"@type":       "User",
		"name":        localPart,
		"domainId":    c.domainID,
		"description": strings.TrimSpace(description),
		"credentials": map[string]any{
			"0": map[string]any{
				"@type":  "Password",
				"secret": password,
			},
		},
		"roles":       map[string]any{"@type": "User"},
		"permissions": map[string]any{"@type": "Inherit"},
		"locale":      "en-US",
	}
	tuples, err := c.call(ctx, [][]any{
		{"x:Account/set", map[string]any{"create": map[string]any{"m1": payload}}, "s1"},
	})
	if err != nil {
		return nil, err
	}
	var setRes struct {
		Created map[string]struct {
			ID string `json:"id"`
		} `json:"created"`
		NotCreated map[string]struct {
			Type        string `json:"type"`
			Description string `json:"description"`
		} `json:"notCreated"`
	}
	if err := json.Unmarshal(tuples[0][1], &setRes); err != nil {
		return nil, err
	}
	if nc, failed := setRes.NotCreated["m1"]; failed {
		if strings.Contains(strings.ToLower(nc.Description), "already exists") || nc.Type == "alreadyExists" {
			return nil, ErrAlreadyExists
		}
		return nil, fmt.Errorf("create mailbox rejected (%s): %s", nc.Type, nc.Description)
	}
	created, ok := setRes.Created["m1"]
	if !ok || created.ID == "" {
		return nil, errors.New("stalwart did not return created account id")
	}
	return c.GetAccount(ctx, created.ID)
}

func (c *Client) updateAccount(ctx context.Context, id string, patch map[string]any) error {
	tuples, err := c.call(ctx, [][]any{
		{"x:Account/set", map[string]any{"update": map[string]any{id: patch}}, "u1"},
	})
	if err != nil {
		return err
	}
	var setRes struct {
		NotUpdated map[string]struct {
			Type        string `json:"type"`
			Description string `json:"description"`
		} `json:"notUpdated"`
	}
	if err := json.Unmarshal(tuples[0][1], &setRes); err != nil {
		return err
	}
	if nu, failed := setRes.NotUpdated[id]; failed {
		return fmt.Errorf("update mailbox rejected (%s): %s", nu.Type, nu.Description)
	}
	return nil
}

// SetPassword changes the mailbox password in Stalwart, preserving active/disabled status.
func (c *Client) SetPassword(ctx context.Context, id, newPassword string) error {
	acc, err := c.GetAccount(ctx, id)
	if err != nil {
		return err
	}
	if acc.HasPassword {
		return c.updateAccount(ctx, id, map[string]any{
			"credentials/0/secret": newPassword,
		})
	}
	return c.updateAccount(ctx, id, map[string]any{
		"credentials": map[string]any{
			"0": map[string]any{
				"@type":  "Password",
				"secret": newPassword,
			},
		},
	})
}

// SetEnabled enables or disables login/sending for a Stalwart mailbox by expiring credential 0.
func (c *Client) SetEnabled(ctx context.Context, id string, enabled bool) error {
	acc, err := c.GetAccount(ctx, id)
	if err != nil {
		return err
	}
	if !acc.HasPassword {
		return errors.New("mailbox has no password credential configured in stalwart")
	}
	var exp any
	if !enabled {
		exp = "2020-01-01T00:00:00Z"
	}
	return c.updateAccount(ctx, id, map[string]any{
		"credentials/0/expiresAt": exp,
	})
}

// UpdateDescription updates the display description of a Stalwart account.
func (c *Client) UpdateDescription(ctx context.Context, id, description string) error {
	if _, err := c.GetAccount(ctx, id); err != nil {
		return err
	}
	return c.updateAccount(ctx, id, map[string]any{
		"description": strings.TrimSpace(description),
	})
}

// DeleteAccount removes a Stalwart mailbox from the configured domain.
func (c *Client) DeleteAccount(ctx context.Context, id string) error {
	if _, err := c.GetAccount(ctx, id); err != nil {
		return err
	}
	tuples, err := c.call(ctx, [][]any{
		{"x:Account/set", map[string]any{"destroy": []string{id}}, "d1"},
	})
	if err != nil {
		return err
	}
	var setRes struct {
		NotDestroyed map[string]struct {
			Type        string `json:"type"`
			Description string `json:"description"`
		} `json:"notDestroyed"`
	}
	if err := json.Unmarshal(tuples[0][1], &setRes); err != nil {
		return err
	}
	if nd, failed := setRes.NotDestroyed[id]; failed {
		return fmt.Errorf("delete mailbox rejected (%s): %s", nd.Type, nd.Description)
	}
	return nil
}
