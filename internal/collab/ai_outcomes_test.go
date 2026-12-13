package collab

import (
	"strconv"
	"testing"

	"github.com/google/uuid"

	"github.com/useopendesk/opendesk/internal/auth"
)

// AI draft outcomes (contracts/collab.md "AI draft outcomes", GH#261): the server records
// what became of each AI draft (sent as written, sent edited, discarded, replaced by a
// person's own reply, abandoned when the conversation was done) and keeps the AI's last
// text even after a person takes the draft over. A person may add feedback. Only the key
// that wrote a draft reads it back, through a cursor feed.

type outcomesPage struct {
	Data       []AIDraftOutcome `json:"data"`
	NextCursor *string          `json:"next_cursor"`
}

func TestAIDraftOutcomes(t *testing.T) {
	w, g, a, threads := queueWorld(t, 5)
	_ = g
	botKey := w.key(w.agent, "Local drafter", auth.ScopeCollabDraft)
	bot := w.api(botKey)
	other := w.api(w.key(w.agent, "Other drafter", auth.ScopeCollabDraft))
	human := w.api(w.agent)
	var e apiError

	// draft has the key save a reply to conversation i, labelled ref.
	draft := func(i int, html, ref string) MailMessage {
		t.Helper()
		m := w.messageByRemote(a, "m"+strconv.Itoa(i+1))
		var d MailMessage
		if st := doJSON(t, "POST", bot.URL+"/v1/collab/drafts", map[string]any{"account_id": a.ID, "mode": "reply", "message_id": m.ID,
			"to": []string{"frank@example.com"}, "subject": "", "body_html": html, "client_ref": ref}, &d); st != 200 || d.AIDraft == nil {
			t.Fatalf("draft %d: %d %+v", i, st, d)
		}
		if d.AIDraft.Outcome != nil || d.AIDraft.Client != "Local drafter" {
			t.Fatalf("new AI draft: %+v", d.AIDraft)
		}
		return d
	}
	feed := func(srv, cursor string) outcomesPage {
		t.Helper()
		var pg outcomesPage
		url := srv + "/v1/collab/ai-drafts/outcomes"
		if cursor != "" {
			url += "?cursor=" + cursor
		}
		if st := doJSON(t, "GET", url, nil, &pg); st != 200 {
			t.Fatalf("feed: %d", st)
		}
		return pg
	}

	// Nothing has happened yet: the feed is empty.
	d0 := draft(0, "<p>About $2 each.</p>", "prompt:replies@v14")
	if pg := feed(bot.URL, ""); len(pg.Data) != 0 {
		t.Fatalf("feed before any outcome: %+v", pg.Data)
	}

	// 1. Sent as the AI wrote it.
	var sent0 MailMessage
	if st := doJSON(t, "POST", human.URL+"/v1/collab/drafts/"+d0.ID.String()+"/send", nil, &sent0); st != 200 {
		t.Fatalf("send d0: %d", st)
	}
	if sent0.AIDraft == nil || sent0.AIDraft.Outcome == nil || *sent0.AIDraft.Outcome != OutcomeSentUnchanged {
		t.Fatalf("sent message's AI draft: %+v", sent0.AIDraft)
	}

	// 2. A person edits it (taking it over), then sends: edited, and the AI's own last
	// text is what the feed returns.
	d1 := draft(1, "<p>First try.</p>", "")
	if st := doJSON(t, "PUT", bot.URL+"/v1/collab/drafts/"+d1.ID.String(), map[string]any{"to": []string{"frank@example.com"},
		"subject": "Re: Q2", "body_html": "<p>Second try.</p>", "client_ref": "prompt:replies@v15"}, nil); st != 200 {
		t.Fatalf("AI saves again: %d", st)
	}
	var taken MailMessage
	if st := doJSON(t, "PUT", human.URL+"/v1/collab/drafts/"+d1.ID.String(), map[string]any{"to": []string{"frank@example.com"},
		"subject": "Re: Q2", "body_html": "<p>Second try, checked: $1.90.</p>"}, &taken); st != 200 || taken.DraftedByAI != nil ||
		taken.AIDraft == nil {
		t.Fatalf("take over: %d %+v", st, taken)
	}
	if st := doJSON(t, "POST", human.URL+"/v1/collab/drafts/"+d1.ID.String()+"/send", nil, nil); st != 200 {
		t.Fatalf("send d1: %d", st)
	}

	// 3. Discarded.
	d2 := draft(2, "<p>Wrong answer.</p>", "")
	if st := doJSON(t, "DELETE", human.URL+"/v1/collab/drafts/"+d2.ID.String(), nil, nil); st != 204 {
		t.Fatalf("discard: %d", st)
	}

	// 4. A person writes their own reply instead.
	d3 := draft(3, "<p>Maybe.</p>", "")
	m4 := w.messageByRemote(a, "m4")
	var own MailMessage
	if st := doJSON(t, "POST", human.URL+"/v1/collab/messages", map[string]any{"account_id": a.ID, "mode": "reply", "message_id": m4.ID,
		"to": []string{"frank@example.com"}, "subject": "", "body_html": "<p>Yes, definitely.</p>"}, &own); st != 200 {
		t.Fatalf("own reply: %d", st)
	}
	if own.AIDraft != nil {
		t.Fatalf("a person's own reply carries an AI draft: %+v", own.AIDraft)
	}

	// 5. Done without sending it.
	d4 := draft(4, "<p>Not needed.</p>", "")
	if st := doJSON(t, "POST", human.URL+"/v1/collab/threads/actions", map[string]any{"thread_ids": []uuid.UUID{threads[4]},
		"action": "done"}, nil); st != 200 {
		t.Fatalf("done: %d", st)
	}

	pg := feed(bot.URL, "")
	want := map[uuid.UUID]string{d0.ID: OutcomeSentUnchanged, d1.ID: OutcomeSentEdited, d2.ID: OutcomeDiscarded,
		d3.ID: OutcomeReplaced, d4.ID: OutcomeAbandoned}
	if len(pg.Data) != len(want) {
		t.Fatalf("feed: %d items %+v", len(pg.Data), pg.Data)
	}
	for _, o := range pg.Data {
		if o.Outcome == nil || *o.Outcome != want[o.DraftID] {
			t.Errorf("draft %s: outcome %v, want %s", o.DraftID, o.Outcome, want[o.DraftID])
		}
		switch o.DraftID {
		case d0.ID:
			if o.ClientRef != "prompt:replies@v14" || o.SentMessageID == nil || *o.SentMessageID != sent0.ID ||
				draftWords(o.AIBodyHTML) != "About $2 each." || o.TakenOverAt != nil {
				t.Errorf("sent unchanged: %+v", o)
			}
		case d1.ID:
			if o.ClientRef != "prompt:replies@v15" || draftWords(o.AIBodyHTML) != "Second try." || o.TakenOverAt == nil {
				t.Errorf("sent edited: %+v", o)
			}
		case d3.ID:
			if o.SentMessageID == nil || *o.SentMessageID != own.ID {
				t.Errorf("replaced: %+v", o)
			}
		}
	}
	// The discarded draft stays reachable on its conversation for feedback (GH#437); a
	// replaced draft still waiting is the draft itself.
	var d2Rec uuid.UUID
	for _, o := range pg.Data {
		if o.DraftID == d2.ID {
			d2Rec = o.ID
		}
	}
	var gone MailThreadDetail
	if st := doJSON(t, "GET", human.URL+"/v1/collab/threads/"+threads[2].String(), nil, &gone); st != 200 ||
		len(gone.UnusedAIDrafts) != 1 || gone.UnusedAIDrafts[0].ID != d2Rec || gone.UnusedAIDrafts[0].Outcome == nil ||
		*gone.UnusedAIDrafts[0].Outcome != OutcomeDiscarded || gone.UnusedAIDrafts[0].HasFeedback {
		t.Fatalf("discarded draft on its conversation: %d %+v", st, gone.UnusedAIDrafts)
	}
	var waiting MailThreadDetail
	if st := doJSON(t, "GET", human.URL+"/v1/collab/threads/"+threads[3].String(), nil, &waiting); st != 200 || len(waiting.UnusedAIDrafts) != 0 {
		t.Fatalf("replaced draft still waiting: %d %+v", st, waiting.UnusedAIDrafts)
	}
	if st := doJSON(t, "PUT", human.URL+"/v1/collab/ai-drafts/"+d2Rec.String()+"/feedback", map[string]any{"reason": "should_not_answer"}, nil); st != 204 {
		t.Fatalf("feedback on a discarded draft: %d", st)
	}
	if st := doJSON(t, "GET", human.URL+"/v1/collab/threads/"+threads[2].String(), nil, &gone); st != 200 || !gone.UnusedAIDrafts[0].HasFeedback {
		t.Fatalf("discarded draft after feedback: %+v", gone.UnusedAIDrafts)
	}
	pg = feed(bot.URL, "")
	cursor := pg.Data[len(pg.Data)-1].Cursor
	if more := feed(bot.URL, cursor); len(more.Data) != 0 {
		t.Fatalf("past the last cursor: %+v", more.Data)
	}

	// Paging.
	var first outcomesPage
	if st := doJSON(t, "GET", bot.URL+"/v1/collab/ai-drafts/outcomes?limit=2", nil, &first); st != 200 || len(first.Data) != 2 ||
		first.NextCursor == nil {
		t.Fatalf("page: %d %+v", st, first)
	}
	if rest := feed(bot.URL, *first.NextCursor); len(rest.Data) != 3 {
		t.Fatalf("rest: %+v", rest.Data)
	}

	// Feedback from a person brings the draft back past the cursor, without its words in
	// the audit log. The key cannot give feedback, and the feed is the key's alone.
	fb := map[string]any{"reason": "wrong_facts", "note": "Price is per case, not per bottle.", "better_answer_html": "<p>$2 per case.</p>"}
	if st := doJSON(t, "PUT", bot.URL+"/v1/collab/ai-drafts/"+sent0.AIDraft.ID.String()+"/feedback", fb, &e); st != 403 {
		t.Fatalf("key gives feedback: %d", st)
	}
	if st := doJSON(t, "PUT", human.URL+"/v1/collab/ai-drafts/"+sent0.AIDraft.ID.String()+"/feedback",
		map[string]any{"reason": "made_up"}, &e); st != 422 {
		t.Fatalf("unknown reason: %d", st)
	}
	if st := doJSON(t, "PUT", human.URL+"/v1/collab/ai-drafts/"+sent0.AIDraft.ID.String()+"/feedback", fb, nil); st != 204 {
		t.Fatalf("feedback: %d", st)
	}
	again := feed(bot.URL, cursor)
	if len(again.Data) != 1 || again.Data[0].DraftID != d0.ID || again.Data[0].Feedback == nil ||
		again.Data[0].Feedback.Reason != "wrong_facts" || again.Data[0].Feedback.Note != "Price is per case, not per bottle." ||
		draftWords(again.Data[0].Feedback.BetterAnswerHTML) != "$2 per case." {
		t.Fatalf("feedback in the feed: %+v", again.Data)
	}
	if n := w.count(`SELECT count(*) FROM audit_logs WHERE action = 'collab.ai_draft_feedback' AND entity_id = $1
		AND actor_user_id = $2 AND data::text NOT LIKE '%per case%'`, sent0.AIDraft.ID, w.agent.UserID); n != 1 {
		t.Fatalf("%d feedback audit entries without the words", n)
	}
	if pg := feed(other.URL, ""); len(pg.Data) != 0 {
		t.Fatalf("another key reads this key's outcomes: %+v", pg.Data)
	}
	if st := doJSON(t, "GET", human.URL+"/v1/collab/ai-drafts/outcomes", nil, &e); st != 403 {
		t.Fatalf("a person reads the feed: %d", st)
	}

	// A draft already settled keeps its final outcome; a draft the conversation's member
	// no longer sees drops out of the feed.
	mustExec(t, w.d, `UPDATE collab_accounts SET visibility = 'private', owner_id = $2 WHERE id = $1`, a.ID, w.agent2.UserID)
	if pg := feed(bot.URL, ""); len(pg.Data) != 0 {
		t.Fatalf("outcomes of conversations the member no longer sees: %+v", pg.Data)
	}
}

// Undoing Done puts the conversation back in Needs action: its AI draft, still waiting, is no
// longer abandoned. One already sent or discarded keeps its outcome.
func TestAIDraftAbandonedUndone(t *testing.T) {
	w, _, a, threads := queueWorld(t, 2)
	bot := w.api(w.key(w.agent, "Local drafter", auth.ScopeCollabDraft))
	human := w.api(w.agent)
	drafts := make([]MailMessage, 2)
	for i := range drafts {
		m := w.messageByRemote(a, "m"+strconv.Itoa(i+1))
		if st := doJSON(t, "POST", bot.URL+"/v1/collab/drafts", map[string]any{"account_id": a.ID, "mode": "reply", "message_id": m.ID,
			"to": []string{"frank@example.com"}, "subject": "", "body_html": "<p>Draft.</p>"}, &drafts[i]); st != 200 || drafts[i].AIDraft == nil {
			t.Fatalf("draft %d: %d", i, st)
		}
	}
	handle := func(action string) {
		t.Helper()
		if st := doJSON(t, "POST", human.URL+"/v1/collab/threads/actions", map[string]any{"thread_ids": threads, "action": action}, nil); st != 200 {
			t.Fatalf("%s: %d", action, st)
		}
	}
	outcome := func(d MailMessage) string {
		t.Helper()
		var o *string
		if err := w.d.DB.Pool.QueryRow(w.ctx, `SELECT outcome FROM collab_ai_drafts WHERE draft_message_id = $1`, d.ID).Scan(&o); err != nil {
			t.Fatal(err)
		}
		if o == nil {
			return ""
		}
		return *o
	}
	handle("done")
	// The second draft is discarded after Done: final.
	if st := doJSON(t, "DELETE", human.URL+"/v1/collab/drafts/"+drafts[1].ID.String(), nil, nil); st != 204 {
		t.Fatalf("discard: %d", st)
	}
	handle("needs_action")
	if o := outcome(drafts[0]); o != "" {
		t.Fatalf("waiting draft after undo: %q", o)
	}
	if o := outcome(drafts[1]); o != OutcomeDiscarded {
		t.Fatalf("discarded draft after undo: %q", o)
	}
	handle("done")
	if o := outcome(drafts[0]); o != OutcomeAbandoned {
		t.Fatalf("done again: %q", o)
	}
}

// A quoted AI draft sent as the AI wrote it is sent_unchanged after the composer re-renders
// it, which drops the Gmail wrapper and leaves the "On ... wrote:" line a paragraph of its
// own; an edit to the reply's text is still sent_edited (GH#746).
func TestAIDraftOutcomeQuoted(t *testing.T) {
	w, _, a, _ := queueWorld(t, 2)
	bot := w.api(w.key(w.agent, "Local drafter", auth.ScopeCollabDraft))
	human := w.api(w.agent)
	const attribution = "On Mon, Dec 7, 2026 at 9:14 AM, Frank &lt;frank@example.com&gt; wrote:"
	const quoted = `<blockquote class="gmail_quote"><p>What does a case cost?</p></blockquote>`
	send := func(i int, reply string) string {
		t.Helper()
		m := w.messageByRemote(a, "m"+strconv.Itoa(i+1))
		var d MailMessage
		if st := doJSON(t, "POST", bot.URL+"/v1/collab/drafts", map[string]any{"account_id": a.ID, "mode": "reply", "message_id": m.ID,
			"to": []string{"frank@example.com"}, "subject": "",
			"body_html": `<p>About $2 each.</p><p>Thanks for asking.</p><div class="gmail_quote"><div>` + attribution + `</div>` + quoted + `</div>`},
			&d); st != 200 || d.AIDraft == nil {
			t.Fatalf("AI draft %d: %d %+v", i, st, d)
		}
		// The composer saves what its editor holds when the person sends.
		if st := doJSON(t, "PUT", human.URL+"/v1/collab/drafts/"+d.ID.String(), map[string]any{"to": []string{"frank@example.com"},
			"subject": d.Subject, "body_html": reply + `<p>` + attribution + `</p>` + quoted}, nil); st != 200 {
			t.Fatalf("composer save %d: %d", i, st)
		}
		var sent MailMessage
		if st := doJSON(t, "POST", human.URL+"/v1/collab/drafts/"+d.ID.String()+"/send", nil, &sent); st != 200 {
			t.Fatalf("send %d: %d", i, st)
		}
		if sent.AIDraft == nil || sent.AIDraft.Outcome == nil {
			t.Fatalf("sent %d: AI draft %+v", i, sent.AIDraft)
		}
		return *sent.AIDraft.Outcome
	}
	if o := send(0, `<p>About $2 each.</p><p>Thanks for asking.</p>`); o != OutcomeSentUnchanged {
		t.Errorf("quoted draft sent as written: %q, want %q", o, OutcomeSentUnchanged)
	}
	if o := send(1, `<p>About $1.90 each.</p><p>Thanks for asking.</p>`); o != OutcomeSentEdited {
		t.Errorf("quoted draft with an edited sentence: %q, want %q", o, OutcomeSentEdited)
	}
}

func TestDraftWords(t *testing.T) {
	for _, c := range []struct{ a, b string }{
		{"<p>Hello  there</p>", "<div>Hello there</div>"},
		{"<p>Hi</p>", `<p>Hi</p><div class="od-signature"><p>All the best,<br>Justin</p></div>`},
		{"<p>Hi</p>", `<p>Hi</p><blockquote>On Monday Frank wrote: price?</blockquote>`},
		{"<p>Hi</p>", `<p>Hi</p><div class="gmail_quote"><div>On Mon, Dec 7, 2026 at 9:14 AM Frank wrote:</div><blockquote class="gmail_quote"><p>Price?</p></blockquote></div>`},
		{"<p>Hi</p>", `<p>Hi</p><p>On Mon, Dec 7, 2026 at 9:14 AM Frank wrote:</p><p></p><blockquote><p>Price?</p></blockquote>`},
		{"<p>Hi</p>", `<p>Hi</p><blockquote class="gmail_quote"><p>----- Original Message -----<br>From: Frank</p><p>Price?</p></blockquote>`},
	} {
		if draftWords(c.a) != draftWords(c.b) {
			t.Errorf("%q vs %q: %q != %q", c.a, c.b, draftWords(c.a), draftWords(c.b))
		}
	}
	if draftWords("<p>$2 each</p>") == draftWords("<p>$1.90 each</p>") {
		t.Fatal("an edit reads as unchanged")
	}
	// Only the line right before the quote is its attribution.
	if draftWords("<p>Hi</p><blockquote><p>Price?</p></blockquote>") ==
		draftWords("<p>Hi</p><p>On Monday I wrote: check the price.</p><p>Also see below.</p><blockquote><p>Price?</p></blockquote>") {
		t.Fatal("an added line above the quote reads as unchanged")
	}
}
