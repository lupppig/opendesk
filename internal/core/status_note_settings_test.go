package core

import (
	"reflect"
	"testing"
)

// TestNoteRequiredStatuses checks the statuses that ask for a note are stored once each, in
// the order of the statuses, and every status but open is taken.
func TestNoteRequiredStatuses(t *testing.T) {
	in := []string{"closed", "on_hold", "pending", "pending", "solved"}
	out, err := validateSettings(&CoreWorkspaceSettings{NoteRequiredStatuses: &in})
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"pending", "on_hold", "solved", "closed"}; !reflect.DeepEqual(out["note_required_statuses"], want) {
		t.Fatalf("stored %v", out["note_required_statuses"])
	}
	none := []string{}
	if out, err = validateSettings(&CoreWorkspaceSettings{NoteRequiredStatuses: &none}); err != nil || len(out["note_required_statuses"].([]string)) != 0 {
		t.Fatalf("empty: %v %v", out, err)
	}
	for _, bad := range [][]string{{"open"}, {"pending", "nonsense"}} {
		if _, err := validateSettings(&CoreWorkspaceSettings{NoteRequiredStatuses: &bad}); err == nil {
			t.Fatalf("%v taken", bad)
		}
	}
}
