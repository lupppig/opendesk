package mcpserver

import (
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/useopendesk/opendesk/internal/auth"
	"github.com/useopendesk/opendesk/internal/collab"
	"github.com/useopendesk/opendesk/internal/crypto"
)

// A reply's recipients follow the composer: the sender or its Reply-To, the recipients of
// mail the account wrote, and everyone else on reply all, never the account's own addresses.
func TestReplyRecipients(t *testing.T) {
	d := &apiMailDetail{}
	d.Account.Email = "sales@acme.test"
	d.Account.Identities = append(d.Account.Identities, struct {
		Email   string `json:"email"`
		CanSend bool   `json:"can_send"`
	}{Email: "Orders@acme.test", CanSend: true})
	in := &apiMailMessage{From: mailAddress{Email: "Frank@Example.com"},
		To: []mailAddress{{Email: "orders@acme.test"}, {Email: "gina@example.com"}}, Cc: []mailAddress{{Email: "hal@example.com"}, {Email: "frank@example.com"}}}

	to, cc := replyRecipients(d, in, false)
	if !slices.Equal(to, []string{"frank@example.com"}) || len(cc) != 0 {
		t.Fatalf("reply: %v %v", to, cc)
	}
	to, cc = replyRecipients(d, in, true)
	if !slices.Equal(to, []string{"frank@example.com"}) || !slices.Equal(cc, []string{"gina@example.com", "hal@example.com"}) {
		t.Fatalf("reply all: %v %v", to, cc)
	}
	in.ReplyTo = []mailAddress{{Email: "desk@example.com"}}
	if to, _ = replyRecipients(d, in, false); !slices.Equal(to, []string{"desk@example.com"}) {
		t.Fatalf("reply-to: %v", to)
	}
	out := &apiMailMessage{Outgoing: true, From: mailAddress{Email: "sales@acme.test"}, To: []mailAddress{{Email: "ivy@example.com"}}}
	if to, _ = replyRecipients(d, out, false); !slices.Equal(to, []string{"ivy@example.com"}) {
		t.Fatalf("own mail: %v", to)
	}
}

func TestMCPDraftQuotesOriginal(t *testing.T) {
	e := newEnv(t)
	from, own := collab.Address{Name: "Buyer & Co", Email: "buyer@example.invalid"}, collab.Address{Email: "sales@example.invalid"}
	account, err := collab.CreateDemoAccount(e.Ctx, e.D, e.WS.ID, collab.DemoAccount{OwnerID: e.WS.Owner.ID, Email: own.Email})
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	_, err = collab.AddDemoThreads(e.Ctx, e.D, e.WS.ID, account, []collab.DemoThread{{
		Messages: []collab.DemoMessage{
			{From: from, To: []collab.Address{own}, Subject: "Order <42>", HTML: "<p>First question.</p>", Date: now.Add(-3 * time.Minute), Folders: []string{"inbox"}},
			{From: from, To: []collab.Address{own}, Cc: []collab.Address{{Email: "copy@example.invalid"}}, Subject: "Re: Order <42>", HTML: "<p>Could you confirm &lt;Friday&gt;?</p>", Date: now.Add(-2 * time.Minute), Folders: []string{"inbox"}},
			{From: own, To: []collab.Address{from}, Subject: "Re: Order <42>", HTML: "<p>Earlier outgoing reply.</p>", Date: now.Add(-time.Minute), SentBy: &e.WS.Owner.ID, Folders: []string{"sent"}},
		},
	}})
	if err != nil {
		t.Fatal(err)
	}

	key := e.APIKey(e.WS, auth.ScopeCollabDraft)
	e.Exec(`UPDATE api_keys SET created_by = $1 WHERE workspace_id = $2 AND key_hash = $3`, e.WS.Owner.ID, e.WS.ID, crypto.HashToken(key))
	session := e.session(key)
	var inbox struct {
		Conversations []outConversation `json:"conversations"`
	}
	call(t, session, "list_collab_conversations", map[string]any{"account_id": account.String()}, &inbox)
	if len(inbox.Conversations) != 1 {
		t.Fatalf("conversations: %+v", inbox)
	}
	thread := inbox.Conversations[0].ID

	read := func() []collab.MailMessage {
		t.Helper()
		r := e.Do("GET", "/v1/collab/threads/"+thread, e.WS.Owner.As(e.WS), nil)
		if r.Status != http.StatusOK {
			t.Fatalf("read: %d %s", r.Status, r.Body)
		}
		var detail collab.MailThreadDetail
		r.JSON(t, &detail)
		return detail.Messages
	}
	originals := read()
	if len(originals) != 3 {
		t.Fatalf("originals: %v", originals)
	}
	save := func(args map[string]any, parent collab.MailMessage, wantRefs []string, originalText, written string, quoted bool) string {
		t.Helper()
		args["conversation"], args["body"] = thread, written
		var saved collabDraftResult
		call(t, session, "draft_collab_reply", args, &saved)
		for _, m := range read() {
			if m.ID.String() != saved.DraftID {
				continue
			}
			if !m.Draft || m.InReplyToID == nil || *m.InReplyToID != parent.ID {
				t.Fatalf("reply parent: %+v", m)
			}
			var irt string
			var refs []string
			if err := e.D.DB.Pool.QueryRow(e.Ctx, `SELECT in_reply_to, refs FROM collab_messages WHERE id = $1`, m.ID).Scan(&irt, &refs); err != nil {
				t.Fatal(err)
			}
			if irt != parent.MessageID || !slices.Equal(refs, wantRefs) {
				t.Fatalf("stored MIME headers: In-Reply-To %q, References %v; want %q and %v", irt, refs, parent.MessageID, wantRefs)
			}
			want := 0
			if quoted {
				want = 1
				if !strings.Contains(m.BodyHTML, "Buyer &amp; Co") {
					t.Fatalf("unsafe or missing quote header: %s", m.BodyHTML)
				}
			}
			if strings.Count(m.BodyHTML, `<blockquote class="gmail_quote">`) != want ||
				strings.Count(m.BodyText, originalText) != want || !strings.HasPrefix(m.BodyText, written) ||
				strings.Contains(m.BodyText, "Earlier outgoing reply.") {
				t.Fatalf("draft HTML: %s\nDraft text: %s", m.BodyHTML, m.BodyText)
			}
			return saved.DraftID
		}
		t.Fatal("MCP reply was not saved as a draft")
		return ""
	}
	older, incoming := originals[0], originals[1]
	refs := []string{older.MessageID, incoming.MessageID}
	draftID := save(map[string]any{}, incoming, refs, "Could you confirm <Friday>?", "Friday works.", true)
	save(map[string]any{"draft_id": draftID}, incoming, refs, "Could you confirm <Friday>?", "Friday morning works.", true)
	save(map[string]any{"draft_id": draftID, "include_quote": false}, incoming, refs, "Could you confirm <Friday>?", "Friday afternoon works.", false)
	save(map[string]any{"draft_id": draftID}, incoming, refs, "Could you confirm <Friday>?", "Friday afternoon works.", true)
	save(map[string]any{"message_id": older.ID.String()}, older, []string{older.MessageID}, "First question.", "Yes, I can.", true)
}

func TestMCPDraftAttachments(t *testing.T) {
	e := newEnv(t)
	account, err := collab.CreateDemoAccount(e.Ctx, e.D, e.WS.ID, collab.DemoAccount{
		OwnerID: e.WS.Owner.ID, Email: "sales@example.invalid",
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = collab.AddDemoThreads(e.Ctx, e.D, e.WS.ID, account, []collab.DemoThread{{
		Messages: []collab.DemoMessage{{
			From: collab.Address{Email: "buyer@example.invalid"}, To: []collab.Address{{Email: "sales@example.invalid"}},
			Subject: "Quote?", HTML: "<p>Can you send a quote?</p>", Folders: []string{"inbox"},
		}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	connect := func() *mcp.ClientSession {
		t.Helper()
		key := e.APIKey(e.WS, auth.ScopeCollabDraft)
		e.Exec(`UPDATE api_keys SET created_by = $1 WHERE workspace_id = $2 AND key_hash = $3`, e.WS.Owner.ID, e.WS.ID, crypto.HashToken(key))
		return e.session(key)
	}
	bot := connect()
	var inbox struct {
		Conversations []outConversation `json:"conversations"`
	}
	call(t, bot, "list_collab_conversations", map[string]any{"account_id": account.String()}, &inbox)
	if len(inbox.Conversations) != 1 {
		t.Fatalf("conversations: %+v", inbox)
	}
	thread := inbox.Conversations[0].ID

	refused := func(s *mcp.ClientSession, tool string, args map[string]any, code string) {
		t.Helper()
		res := call(t, s, tool, args, nil)
		var problem struct {
			Code string `json:"code"`
		}
		if !res.IsError || json.Unmarshal([]byte(text(res)), &problem) != nil || problem.Code != code {
			t.Fatalf("%s should return %s, got %s", tool, code, text(res))
		}
	}
	refused(bot, "upload_collab_attachment", map[string]any{"filename": "blocked.exe", "content_base64": "dGVzdA=="}, "file_type_refused")
	upload := func(filename, text string) string {
		t.Helper()
		var file outAttachment
		call(t, bot, "upload_collab_attachment", map[string]any{
			"filename": filename, "content_base64": base64.StdEncoding.EncodeToString([]byte(text)),
		}, &file)
		return file.AttachmentID
	}
	args := map[string]any{"conversation": thread, "body": "See the quote.", "attachment_ids": []string{upload("quote.txt", "Price: 42")}}
	refused(connect(), "draft_collab_reply", args, "validation_failed")

	save := func(want ...string) string {
		t.Helper()
		var draft collabDraftResult
		call(t, bot, "draft_collab_reply", args, &draft)
		if draft.DraftID == "" || !slices.Equal(draft.Attachments, want) ||
			(args["draft_id"] != nil && draft.DraftID != args["draft_id"]) {
			t.Fatalf("saved draft: %+v; want attachments %v", draft, want)
		}
		return draft.DraftID
	}
	args["draft_id"] = save("quote.txt")
	args["body"] = "Please see the quote."
	delete(args, "attachment_ids")
	save("quote.txt")
	args["attachment_ids"] = []string{upload("terms.txt", "Payment in 14 days")}
	save("quote.txt", "terms.txt")

	open := e.Do("GET", "/v1/collab/threads/"+thread, e.WS.Owner.As(e.WS), nil)
	var detail collab.MailThreadDetail
	if open.Status != http.StatusOK || json.Unmarshal(open.Body, &detail) != nil || len(detail.Messages) != 2 {
		t.Fatalf("read the draft as a member: %d %s", open.Status, open.Body)
	}
	draft := detail.Messages[1]
	if !draft.Draft || len(draft.Attachments) != 2 {
		t.Fatalf("reviewable draft: %+v", draft)
	}
	for i, want := range []string{"Price: 42", "Payment in 14 days"} {
		link, err := url.Parse(draft.Attachments[i].URL)
		if err != nil {
			t.Fatal(err)
		}
		resp, err := e.Srv.Client().Get(e.Srv.URL + link.RequestURI())
		if err != nil {
			t.Fatal(err)
		}
		data, err := io.ReadAll(resp.Body)
		resp.Body.Close()
		if err != nil || resp.StatusCode != http.StatusOK || string(data) != want {
			t.Fatalf("attachment %d: status %d, data %q, err %v", i, resp.StatusCode, data, err)
		}
	}
}
