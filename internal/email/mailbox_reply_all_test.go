package email

import (
	"net/http"
	"testing"
)

func TestMailboxReplyAll(t *testing.T) {
	w := newWorld(t)
	m := w.mailbox(InboundForwarding, OutboundSystem, nil)
	srv := w.api(w.admin)
	var out Mailbox
	if code := doJSON(t, http.MethodGet, srv.URL+"/v1/mailboxes/"+m.ID.String(), nil, &out); code != 200 || out.ReplyAll {
		t.Fatalf("default: %d %v", code, out.ReplyAll)
	}
	if code := doJSON(t, http.MethodPatch, srv.URL+"/v1/mailboxes/"+m.ID.String(), map[string]any{"reply_all": true}, &out); code != 200 || !out.ReplyAll {
		t.Fatalf("patch: %d %v", code, out.ReplyAll)
	}
	if n := w.count(`SELECT count(*) FROM audit_logs WHERE workspace_id = $1 AND action = 'mailbox.updated' AND data->'changes' ? 'reply_all' AND data->>'reply_all' = 'true'`, w.wid); n != 1 {
		t.Fatalf("audit %d", n)
	}
	// Another field left out keeps it.
	if code := doJSON(t, http.MethodPatch, srv.URL+"/v1/mailboxes/"+m.ID.String(), map[string]any{"name": "Support desk"}, &out); code != 200 || !out.ReplyAll {
		t.Fatalf("kept: %d %v", code, out.ReplyAll)
	}
	if code := doJSON(t, http.MethodPatch, srv.URL+"/v1/mailboxes/"+m.ID.String(), map[string]any{"reply_all": false}, &out); code != 200 || out.ReplyAll {
		t.Fatalf("off: %d %v", code, out.ReplyAll)
	}
}
