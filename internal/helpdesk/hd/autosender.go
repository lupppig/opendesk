package hd

import "strings"

// Senders and subjects of mail nobody reads a reply to (contracts/agent.md "Email"):
// inbound mail and the AI playground's email channel both use them, so the agent stays
// silent on the same mail in both.

// noReplyLocals are sender local parts that never read a reply.
var noReplyLocals = []string{"noreply", "no-reply", "no_reply", "donotreply", "do-not-reply", "do_not_reply",
	"mailer-daemon", "postmaster", "bounce", "bounces", "notifications", "notification", "alerts", "newsletter"}

// NoReplySender reports an address that never reads a reply.
func NoReplySender(addr string) bool {
	local, _, _ := strings.Cut(strings.ToLower(addr), "@")
	local, _, _ = strings.Cut(local, "+")
	for _, n := range noReplyLocals {
		if local == n || strings.HasPrefix(local, n+"-") || strings.HasPrefix(local, n+".") {
			return true
		}
	}
	return strings.Contains(local, "noreply") || strings.Contains(local, "no-reply") || strings.Contains(local, "donotreply")
}

// AutoReplySubject reports a subject an automatic reply (out of office and the like) carries.
func AutoReplySubject(subject string) bool {
	s := strings.ToLower(subject)
	for _, p := range []string{"automatic reply", "auto reply", "auto-reply", "autoreply", "out of office", "out of the office",
		"abwesenheit", "réponse automatique", "respuesta automática", "risposta automatica"} {
		if strings.Contains(s, p) {
			return true
		}
	}
	return false
}
