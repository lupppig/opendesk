package mcpserver

import (
	"bytes"
	"image"
	"image/color"
	"image/png"
	"os"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/useopendesk/opendesk/internal/auth"
	"github.com/useopendesk/opendesk/internal/crypto"
	"github.com/useopendesk/opendesk/internal/domain"
	"github.com/useopendesk/opendesk/internal/helpdesk/hd"
	"github.com/useopendesk/opendesk/internal/ids"
)

// attach stores a file as an upload would and puts it on the ticket's first message.
func (e *env) attach(tk domain.Ticket, filename string, data []byte) string {
	e.T.Helper()
	a, err := hd.SaveUpload(e.Ctx, e.D.Storage, e.D.DB.Pool, hd.Upload{WorkspaceID: e.WS.ID, Filename: filename,
		Size: int64(len(data)), Body: bytes.NewReader(data)})
	if err != nil {
		e.T.Fatal(err)
	}
	e.Exec(`UPDATE attachments SET message_id = (SELECT id FROM messages WHERE ticket_id = $2 ORDER BY created_at LIMIT 1)
		WHERE workspace_id = $1 AND id = $3`, e.WS.ID, tk.ID, a.ID)
	return a.ID.String()
}

type attachmentRead struct {
	ID          string `json:"id"`
	Filename    string `json:"filename"`
	ContentType string `json:"content_type"`
	SizeBytes   int64  `json:"size_bytes"`
	TicketID    string `json:"ticket_id"`
	Content     string `json:"content"`
	Text        string `json:"text"`
	Truncated   bool   `json:"truncated"`
	Note        string `json:"note"`
}

func pngBytes(t *testing.T) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 4, 4))
	img.Set(1, 1, color.RGBA{R: 200, A: 255})
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestGetAttachment(t *testing.T) {
	e := newEnv(t)
	tk := e.ticket("Invoice question", "See the attached files.")
	pic := pngBytes(t)
	imgID := e.attach(tk, "error.png", pic)
	txtID := e.attach(tk, "notes.txt", []byte("Order 2291 arrived damaged.\nPlease refund."))
	big := strings.Repeat("row,value\n", 6000)
	bigID := e.attach(tk, "export.csv", []byte(big))
	pdfID := e.attach(tk, "manual.pdf", fixture(t, "../../ai/knowledge/testdata/manual.pdf"))
	zipID := e.attach(tk, "archive.zip", []byte("PK\x03\x04 not really a zip"))
	// A script stored under a text type, as mail from outside may arrive, is never returned.
	script := ids.New()
	key := "workspaces/" + e.WS.ID.String() + "/attachments/" + script.String()
	body := []byte("#!/bin/sh\necho hi\n")
	if err := e.D.Storage.Put(e.Ctx, key, bytes.NewReader(body), int64(len(body)), "text/plain"); err != nil {
		t.Fatal(err)
	}
	e.Exec(`INSERT INTO attachments (id, workspace_id, message_id, filename, content_type, size_bytes, storage_key)
		VALUES ($1, $2, (SELECT id FROM messages WHERE ticket_id = $3 LIMIT 1), 'notes2.txt', 'text/plain', $4, $5)`,
		script, e.WS.ID, tk.ID, len(body), key)

	s := e.session(e.APIKey(e.WS, auth.ScopeTicketsRead))

	// get_ticket lists each message's files with their ids.
	var th struct {
		Messages []struct {
			Attachments []struct {
				ID          string `json:"id"`
				Filename    string `json:"filename"`
				ContentType string `json:"content_type"`
				SizeBytes   int64  `json:"size_bytes"`
			} `json:"attachments"`
		} `json:"messages"`
	}
	call(t, s, "get_ticket", map[string]any{"ticket": tk.ID.String()}, &th)
	if len(th.Messages) != 1 || len(th.Messages[0].Attachments) != 6 {
		t.Fatalf("get_ticket attachments: %+v", th)
	}
	first := th.Messages[0].Attachments[0]
	if first.ID != imgID || first.Filename != "error.png" || first.ContentType != "image/png" || first.SizeBytes != int64(len(pic)) {
		t.Fatalf("first attachment: %+v", first)
	}

	// An image comes back as image content, with its details as text.
	res := call(t, s, "get_attachment", map[string]any{"attachment": imgID}, nil)
	if res.IsError || len(res.Content) != 2 {
		t.Fatalf("image: %s", text(res))
	}
	ic, ok := res.Content[1].(*mcp.ImageContent)
	if !ok || ic.MIMEType != "image/png" || !bytes.Equal(ic.Data, pic) {
		t.Fatalf("image content: %#v", res.Content[1])
	}
	if !strings.Contains(text(res), `"content":"image"`) || !strings.Contains(text(res), tk.ID.String()) {
		t.Fatalf("image details: %s", text(res))
	}

	// A text file comes back as its text.
	var got attachmentRead
	call(t, s, "get_attachment", map[string]any{"attachment": txtID}, &got)
	if got.Content != "text" || got.Text != "Order 2291 arrived damaged.\nPlease refund." || got.Truncated || got.Filename != "notes.txt" {
		t.Fatalf("text: %+v", got)
	}

	// A long one is clipped, and says so.
	got = attachmentRead{}
	call(t, s, "get_attachment", map[string]any{"attachment": bigID}, &got)
	if got.Content != "text" || !got.Truncated || got.Note == "" || utf8.RuneCountInString(got.Text) > attachmentChars+4 ||
		!strings.HasPrefix(got.Text, "row,value\nrow,value") {
		t.Fatalf("clipped: content %s truncated %v note %q len %d", got.Content, got.Truncated, got.Note, len(got.Text))
	}

	// A PDF comes back as the text of its pages.
	got = attachmentRead{}
	call(t, s, "get_attachment", map[string]any{"attachment": pdfID}, &got)
	if got.Content != "text" || strings.TrimSpace(got.Text) == "" {
		t.Fatalf("pdf: %+v", got)
	}

	// Other types, and scripts whatever their stored type, come back as details only.
	for _, id := range []string{zipID, script.String()} {
		got = attachmentRead{}
		call(t, s, "get_attachment", map[string]any{"attachment": id}, &got)
		if got.Content != "none" || got.Text != "" || got.Note == "" || got.ID != id {
			t.Fatalf("details only: %+v", got)
		}
	}

	// An id that is no file, or not an id, is refused.
	if res := call(t, s, "get_attachment", map[string]any{"attachment": uuid.NewString()}, nil); !res.IsError || !strings.Contains(text(res), "404") {
		t.Fatalf("unknown id: %s", text(res))
	}
	if res := call(t, s, "get_attachment", map[string]any{"attachment": "../etc/passwd"}, nil); !res.IsError {
		t.Fatalf("bad id: %s", text(res))
	}

	// Another workspace's key finds nothing by the id.
	other := e.NewWorkspace()
	fs := e.session(e.APIKey(other, auth.ScopeTicketsRead))
	if res := call(t, fs, "get_attachment", map[string]any{"attachment": txtID}, nil); !res.IsError || !strings.Contains(text(res), "404") ||
		strings.Contains(text(res), "2291") {
		t.Fatalf("other workspace: %s", text(res))
	}

	// A file on a deleted message is gone with it.
	e.Exec(`UPDATE messages SET deleted_at = now() WHERE ticket_id = $1`, tk.ID)
	if res := call(t, s, "get_attachment", map[string]any{"attachment": txtID}, nil); !res.IsError || !strings.Contains(text(res), "404") {
		t.Fatalf("deleted message: %s", text(res))
	}
}

func TestGetAttachmentFollowsPrivateTeams(t *testing.T) {
	e := newEnv(t)
	team := ids.New()
	e.Exec(`INSERT INTO teams (id, workspace_id, name, private) VALUES ($1, $2, 'Security', true)`, team, e.WS.ID)
	tk := e.ticket("Vulnerability report", "Details attached.")
	e.Exec(`UPDATE tickets SET team_id = $3 WHERE workspace_id = $1 AND id = $2`, e.WS.ID, tk.ID, team)
	id := e.attach(tk, "report.txt", []byte("The secret xyzzy details."))

	plain := e.session(e.APIKey(e.WS, auth.ScopeTicketsRead))
	if res := call(t, plain, "get_attachment", map[string]any{"attachment": id}, nil); !res.IsError || !strings.Contains(text(res), "404") ||
		strings.Contains(text(res), "xyzzy") {
		t.Fatalf("hidden ticket's file: %s", text(res))
	}

	granted := e.APIKey(e.WS, auth.ScopeTicketsRead)
	e.Exec(`UPDATE api_keys SET private_team_ids = ARRAY[$2::uuid] WHERE key_hash = $1`, crypto.HashToken(granted), team)
	var got attachmentRead
	call(t, e.session(granted), "get_attachment", map[string]any{"attachment": id}, &got)
	if got.Text != "The secret xyzzy details." {
		t.Fatalf("granted: %+v", got)
	}
}

func fixture(t *testing.T, path string) []byte {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return b
}
