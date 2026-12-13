package widget_test

import (
	"strings"
	"testing"

	"github.com/useopendesk/opendesk/internal/helpdesk/hdtest"
)

// The widget's texts per language: saved under supported locales with the default
// limits, served with the config, and topic labels kept only for the widget's topics.
func TestWidgetTextsPerLanguage(t *testing.T) {
	e, ws := setup(t)
	admin := ws.Admin.As(ws)
	m := e.Do("PATCH", "/v1/widget/settings", admin, map[string]any{"greeting": "Hi! How can we help?", "title": "Support",
		"suggestions": []string{"Track my order"}, "topics": []map[string]any{{"label": "Billing"}, {"label": "Sales"}}}).Want(t, 200).Map(t)
	if tx, _ := m["texts"].(map[string]any); tx == nil || len(tx) != 0 {
		t.Fatalf("texts default to {}: %v", m["texts"])
	}
	topics, _ := m["topics"].([]any)
	billing := topics[0].(map[string]any)["id"].(string)
	sales := topics[1].(map[string]any)["id"].(string)

	for _, bad := range []map[string]any{
		{"xx": map[string]any{"title": "Hallo"}},
		{"de-DE": map[string]any{"title": "Hallo"}},
		{"de": map[string]any{"title": strings.Repeat("a", 41)}},
		{"de": map[string]any{"launcher_label": strings.Repeat("a", 25)}},
		{"de": map[string]any{"greeting": strings.Repeat("a", 301)}},
		{"de": map[string]any{"intro": "<b>hi</b>"}},
		{"de": map[string]any{"offline_message": strings.Repeat("a", 301)}},
		{"de": map[string]any{"suggestions": []string{"a"}}},
		{"de": map[string]any{"suggestions": []string{"one 1", "two 2", "three", "four", "five"}}},
		{"de": map[string]any{"topics": map[string]string{billing: "R"}}},
		{"de": map[string]any{"title": "Hallo"}, "DE": map[string]any{"title": "Hallo"}},
	} {
		e.Do("PATCH", "/v1/widget/settings", admin, map[string]any{"texts": bad}).Want(t, 422)
	}

	m = e.Do("PATCH", "/v1/widget/settings", admin, map[string]any{"texts": map[string]any{
		"de":    map[string]any{"greeting": " Hallo! Wie können wir helfen? ", "title": "Hilfe", "suggestions": []string{"Bestellung verfolgen"}, "topics": map[string]string{billing: "Rechnung", "tp_gone": "Weg"}},
		"zh-cn": map[string]any{"launcher_label": "聊天"},
		"fr":    map[string]any{"title": "  "},
	}}).Want(t, 200).Map(t)
	tx := m["texts"].(map[string]any)
	de := tx["de"].(map[string]any)
	if len(tx) != 2 || de["greeting"] != "Hallo! Wie können wir helfen?" || de["title"] != "Hilfe" || de["intro"] != nil ||
		tx["zh-CN"].(map[string]any)["launcher_label"] != "聊天" {
		t.Fatalf("saved texts: %v", tx)
	}
	if lt := de["topics"].(map[string]any); len(lt) != 1 || lt[billing] != "Rechnung" {
		t.Fatalf("topic labels: %v", de["topics"])
	}

	// The config carries every language's texts beside the defaults.
	c := e.Do("GET", "/v1/widget/config?key="+ws.WidgetKey, hdtest.Auth{}, nil).Want(t, 200).Map(t)
	ctx := c["texts"].(map[string]any)
	if c["greeting"] != "Hi! How can we help?" || c["title"] != "Support" || ctx["de"].(map[string]any)["title"] != "Hilfe" || ctx["zh-CN"] == nil {
		t.Fatalf("config: %v", c)
	}

	// A topic removed takes its labels with it; a language left with nothing is dropped.
	e.Do("PATCH", "/v1/widget/settings", admin, map[string]any{"texts": map[string]any{"de": map[string]any{"topics": map[string]string{billing: "Rechnung", sales: "Vertrieb"}}}}).Want(t, 200)
	m = e.Do("PATCH", "/v1/widget/settings", admin, map[string]any{"topics": []map[string]any{{"id": sales, "label": "Sales"}}}).Want(t, 200).Map(t)
	de = m["texts"].(map[string]any)["de"].(map[string]any)
	if lt := de["topics"].(map[string]any); len(lt) != 1 || lt[sales] != "Vertrieb" {
		t.Fatalf("pruned labels: %v", de)
	}
	m = e.Do("PATCH", "/v1/widget/settings", admin, map[string]any{"topics": []map[string]any{}}).Want(t, 200).Map(t)
	if tx := m["texts"].(map[string]any); len(tx) != 0 {
		t.Fatalf("empty language kept: %v", tx)
	}

	// {} removes every language; other settings stay.
	e.Do("PATCH", "/v1/widget/settings", admin, map[string]any{"texts": map[string]any{"de": map[string]any{"title": "Hilfe"}}}).Want(t, 200)
	m = e.Do("PATCH", "/v1/widget/settings", admin, map[string]any{"texts": map[string]any{}}).Want(t, 200).Map(t)
	if tx := m["texts"].(map[string]any); len(tx) != 0 || m["title"] != "Support" {
		t.Fatalf("cleared: %v", m)
	}
}
