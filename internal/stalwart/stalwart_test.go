package stalwart

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestClientDomainIsolationAndLifecycle(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user, pass, ok := r.BasicAuth()
		if !ok || user != "desk-directory@perfnext.com" || pass != "secret" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		var req jmapRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		name, _ := req.MethodCalls[0][0].(string)
		switch name {
		case "x:Account/query":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"methodResponses": []any{
					[]any{"x:Account/query", map[string]any{"ids": []string{"di", "dn", "other"}}, "q1"},
					[]any{"x:Account/get", map[string]any{"list": []any{
						map[string]any{
							"id": "di", "@type": "User", "name": "info", "domainId": "d",
							"emailAddress": "info@perfnext.com", "description": "PerfNext",
							"usedDiskQuota": 1024, "createdAt": "2026-12-10T19:00:00Z",
							"credentials": map[string]any{"0": map[string]any{"@type": "Password", "expiresAt": nil}},
						},
						map[string]any{
							"id": "dn", "@type": "User", "name": "desk-directory", "domainId": "d",
							"emailAddress": "desk-directory@perfnext.com", "description": "Directory Admin",
							"credentials": map[string]any{"0": map[string]any{"@type": "Password", "expiresAt": nil}},
						},
						map[string]any{
							"id": "other", "@type": "User", "name": "secret", "domainId": "z",
							"emailAddress": "secret@otherdomain.com", "description": "Other",
							"credentials": map[string]any{"0": map[string]any{"@type": "Password", "expiresAt": nil}},
						},
					}}, "g1"},
				},
			})
		case "x:Account/get":
			args, _ := req.MethodCalls[0][1].(map[string]any)
			idsRaw, _ := args["ids"].([]any)
			id, _ := idsRaw[0].(string)
			if id == "other" {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"methodResponses": []any{
						[]any{"x:Account/get", map[string]any{"list": []any{
							map[string]any{
								"id": "other", "@type": "User", "name": "secret", "domainId": "z",
								"emailAddress": "secret@otherdomain.com",
							},
						}}, "g1"},
					},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"methodResponses": []any{
					[]any{"x:Account/get", map[string]any{"list": []any{
						map[string]any{
							"id": "di", "@type": "User", "name": "info", "domainId": "d",
							"emailAddress": "info@perfnext.com", "description": "PerfNext",
							"credentials": map[string]any{"0": map[string]any{"@type": "Password", "expiresAt": "2020-01-01T00:00:00Z"}},
						},
					}}, "g1"},
				},
			})
		case "x:Account/set":
			args, _ := req.MethodCalls[0][1].(map[string]any)
			if upd, ok := args["update"].(map[string]any); ok {
				for k := range upd {
					if k == "other" {
						t.Fatalf("unexpected cross-domain update")
					}
				}
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"methodResponses": []any{
					[]any{"x:Account/set", map[string]any{"updated": map[string]any{"di": nil}}, "u1"},
				},
			})
		}
	}))
	defer srv.Close()

	c := NewClient(Config{
		URL:       srv.URL,
		AdminUser: "desk-directory@perfnext.com",
		Password:  "secret",
		DomainID:  "d",
		Domain:    "perfnext.com",
	})

	list, err := c.ListAccounts(context.Background())
	if err != nil {
		t.Fatalf("ListAccounts failed: %v", err)
	}
	if len(list) != 1 || list[0].EmailAddress != "info@perfnext.com" || !list[0].Enabled {
		t.Fatalf("unexpected list result: %+v", list)
	}

	if _, err := c.GetAccount(context.Background(), "other"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for cross-domain id, got %v", err)
	}

	acc, err := c.GetAccount(context.Background(), "di")
	if err != nil {
		t.Fatalf("GetAccount failed: %v", err)
	}
	if acc.Enabled {
		t.Fatalf("expected expired credential account to report Enabled=false")
	}

	if err := c.SetEnabled(context.Background(), "di", true); err != nil {
		t.Fatalf("SetEnabled failed: %v", err)
	}
	if err := c.SetPassword(context.Background(), "other", "BlockedPass123!"); !strings.Contains(err.Error(), "not found") {
		t.Fatalf("expected cross-domain SetPassword to fail, got %v", err)
	}
}
