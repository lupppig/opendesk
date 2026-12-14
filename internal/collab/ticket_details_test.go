package collab

import (
	"slices"
	"strings"
	"testing"

	"github.com/useopendesk/opendesk/internal/plan"
)

// The details column's folds are the member's, saved with their sidebar, with or without
// Collab; a client that leaves them out keeps them.
func TestAPISidebarTicketDetails(t *testing.T) {
	w := newWorld(t)
	off := *w.d
	off.Plan = &plan.Service{CollabOff: true}
	w.s = newService(&off)
	srv := w.api(w.agent)
	var prefs SidebarPrefs
	if st := doJSON(t, "GET", srv.URL+"/v1/collab/sidebar", nil, &prefs); st != 200 || prefs.TicketDetails != nil {
		t.Fatalf("default: %d %+v", st, prefs.TicketDetails)
	}
	folded := []string{"fields", "panel:shopify-1"}
	in := SidebarPrefs{Order: []string{"inbox"}, TicketDetails: &TicketDetailsPrefs{Folded: folded}}
	if st := doJSON(t, "PUT", srv.URL+"/v1/collab/sidebar", in, &prefs); st != 200 || prefs.TicketDetails == nil ||
		!slices.Equal(prefs.TicketDetails.Folded, folded) {
		t.Fatalf("put: %d %+v", st, prefs.TicketDetails)
	}
	prefs = SidebarPrefs{}
	if st := doJSON(t, "PUT", srv.URL+"/v1/collab/sidebar", SidebarPrefs{Order: []string{"inbox"}}, &prefs); st != 200 ||
		prefs.TicketDetails == nil || !slices.Equal(prefs.TicketDetails.Folded, folded) {
		t.Fatalf("left out: %d %+v", st, prefs.TicketDetails)
	}
	prefs = SidebarPrefs{}
	if st := doJSON(t, "GET", w.api(w.agent2).URL+"/v1/collab/sidebar", nil, &prefs); st != 200 || prefs.TicketDetails != nil {
		t.Fatalf("other member: %+v", prefs.TicketDetails)
	}
	if st := doJSON(t, "PUT", srv.URL+"/v1/collab/sidebar", SidebarPrefs{TicketDetails: &TicketDetailsPrefs{Folded: []string{strings.Repeat("x", 101)}}}, nil); st != 422 {
		t.Fatalf("long id: %d", st)
	}
}

// The member's order and hidden sections are saved with the folds; the sections a ticket needs
// never hide, and a client that sends only the folds keeps the order and the hidden ones.
func TestAPISidebarTicketDetailsArrange(t *testing.T) {
	w := newWorld(t)
	srv := w.api(w.agent)
	var prefs SidebarPrefs
	order := []string{"customer", "panel:shopify-1", "properties", "links"}
	in := SidebarPrefs{Order: []string{"inbox"}, TicketDetails: &TicketDetailsPrefs{
		Folded: []string{"fields"},
		Order:  order,
		Hidden: []string{"wiki", "properties", "customer", "snooze", "side_conversations"},
	}}
	if st := doJSON(t, "PUT", srv.URL+"/v1/collab/sidebar", in, &prefs); st != 200 || prefs.TicketDetails == nil ||
		!slices.Equal(prefs.TicketDetails.Order, order) || !slices.Equal(prefs.TicketDetails.Hidden, []string{"wiki", "side_conversations"}) {
		t.Fatalf("put: %d %+v", st, prefs.TicketDetails)
	}
	prefs = SidebarPrefs{}
	foldsOnly := SidebarPrefs{Order: []string{"inbox"}, TicketDetails: &TicketDetailsPrefs{Folded: []string{"links"}}}
	if st := doJSON(t, "PUT", srv.URL+"/v1/collab/sidebar", foldsOnly, &prefs); st != 200 || prefs.TicketDetails == nil ||
		!slices.Equal(prefs.TicketDetails.Folded, []string{"links"}) || !slices.Equal(prefs.TicketDetails.Order, order) ||
		!slices.Equal(prefs.TicketDetails.Hidden, []string{"wiki", "side_conversations"}) {
		t.Fatalf("folds only: %d %+v", st, prefs.TicketDetails)
	}
	prefs = SidebarPrefs{}
	reset := SidebarPrefs{Order: []string{"inbox"}, TicketDetails: &TicketDetailsPrefs{Folded: []string{}, Order: []string{}, Hidden: []string{}}}
	if st := doJSON(t, "PUT", srv.URL+"/v1/collab/sidebar", reset, &prefs); st != 200 || prefs.TicketDetails == nil ||
		len(prefs.TicketDetails.Order) != 0 || len(prefs.TicketDetails.Hidden) != 0 {
		t.Fatalf("reset: %d %+v", st, prefs.TicketDetails)
	}
	long := SidebarPrefs{TicketDetails: &TicketDetailsPrefs{Folded: []string{}, Order: []string{strings.Repeat("x", 101)}}}
	if st := doJSON(t, "PUT", srv.URL+"/v1/collab/sidebar", long, nil); st != 422 {
		t.Fatalf("long id: %d", st)
	}
}
