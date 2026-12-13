package customerportal

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/riverqueue/river"

	"github.com/useopendesk/opendesk/internal/helpdesk/hdtest"
	"github.com/useopendesk/opendesk/internal/jobs"
)

// lastMail is the newest platform email queued to address.
func lastMail(t *testing.T, e *hdtest.Env, address string) (subject, html, text string) {
	t.Helper()
	for field, dst := range map[string]*string{"subject": &subject, "html": &html, "text": &text} {
		e.Scalar(`SELECT args->>'`+field+`' FROM river_job WHERE kind='mail.system' AND args->>'to'=$1 ORDER BY id DESC LIMIT 1`, dst, address)
	}
	return subject, html, text
}

// TestPortalMailDesign: the portal's emails are written in the brand's email design, in
// the customer's language: the page's when they asked from it, else the brand's, else the
// workspace's.
func TestPortalMailDesign(t *testing.T) {
	e, ws, id, email := portalEnv(t)
	e.Exec(`INSERT INTO email_templates (workspace_id, brand_id, kind, options) VALUES ($1, $2, 'layout',
		'{"mode":"simple","style":"branded","logo":true,"accent":"#2563EB","footer_html":"<p>{{ brand.name }} Ltd</p>"}')`, ws.ID, ws.BrandID)

	// An invitation in the brand's language (fr) and layout.
	e.Do("POST", "/v1/contacts/"+id.String()+"/portal/invite", ws.Agent.As(ws), map[string]any{}).Want(t, 200)
	subject, html, text := lastMail(t, e, email)
	if subject != "Vous êtes invité sur le portail client de Customer help" {
		t.Errorf("invite subject %q", subject)
	}
	for _, want := range []string{"border-top:3px solid #2563EB", "Ltd</p>", "Suivez vos demandes en ligne", "display:none", "Choisissez un mot de passe pour suivre"} {
		if !strings.Contains(html, want) {
			t.Errorf("invite html lacks %q: %s", want, html)
		}
	}
	if !strings.Contains(text, "Choisir votre mot de passe: http") || !strings.Contains(text, "pendant 7 jours") {
		t.Errorf("invite text %q", text)
	}

	// A password link asked from a page in German is written in German.
	e.Do("POST", base(ws)+"/auth/forgot", hdtest.Auth{}, map[string]any{"email": email, "locale": "de-AT"}).Want(t, 204)
	queued := e.Jobs((jobs.CustomerPortalForgotArgs{}).Kind(), ws.ID)
	var a jobs.CustomerPortalForgotArgs
	if err := json.Unmarshal(queued[len(queued)-1], &a); err != nil {
		t.Fatal(err)
	}
	if err := (&forgotWorker{d: e.D}).Work(e.Ctx, &river.Job[jobs.CustomerPortalForgotArgs]{Args: a}); err != nil {
		t.Fatal(err)
	}
	subject, html, _ = lastMail(t, e, email)
	if subject != "Wählen Sie Ihr Passwort für Customer help" || !strings.Contains(html, "border-top:3px solid #2563EB") {
		t.Errorf("reset %q %s", subject, html)
	}

	// The notice after a new password: in the page's language, its warning beside the link.
	_, token := invitedToken(t, e, email)
	e.Do("POST", base(ws)+"/auth/reset", hdtest.Auth{}, map[string]any{"token": token, "password": password, "locale": "es"}).Want(t, 204)
	subject, html, text = lastMail(t, e, email)
	if subject != "Se cambió la contraseña de tu portal de clientes" || !strings.Contains(html, "Si no fuiste tú, pide ahora un enlace") ||
		!strings.Contains(text, "Abrir el portal de clientes: http") || strings.Contains(text, "#token=") {
		t.Errorf("changed %q %s", subject, text)
	}

	// Without a brand language, the workspace's; without a design, the default layout.
	e.Exec(`DELETE FROM email_templates WHERE workspace_id=$1`, ws.ID)
	e.Exec(`UPDATE brands SET locale='' WHERE id=$1`, ws.BrandID)
	e.Exec(`UPDATE workspaces SET settings = settings || '{"locale":"ar"}' WHERE id=$1`, ws.ID)
	e.Exec(`DELETE FROM customer_password_resets WHERE contact_id=$1`, id)
	e.Do("POST", "/v1/contacts/"+id.String()+"/portal/invite", ws.Agent.As(ws), map[string]any{}).Want(t, 200)
	subject, html, _ = lastMail(t, e, email)
	if subject != "دعوة إلى بوابة عملاء Customer help" || !strings.Contains(html, `dir="rtl"`) || strings.Contains(html, "#2563EB") || !strings.Contains(html, "/reset#token=") {
		t.Errorf("workspace language %q %s", subject, html)
	}
}
