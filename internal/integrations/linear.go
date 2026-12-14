package integrations

// Acting as the app (contracts/integrations.md "Acting as the app"). With an OAuth app the
// operator registered with Linear (MCP_LINEAR_CLIENT_ID), a connection can sign in at
// Linear's own OAuth with actor=app: Linear then attributes what the connection creates to
// the app, not to the person who connected it. Linear's MCP server takes that token as its
// bearer. Two tools of opendesk's own call Linear's GraphQL API directly, so issues and
// comments also carry createAsUser and displayIconUrl: they read "Ollie (via <app>)".

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/useopendesk/opendesk/internal/ai/bots"
	"github.com/useopendesk/opendesk/internal/version"
)

// appSignIn is a product's own OAuth for apps an operator registered.
type appSignIn struct {
	Issuer       string
	AuthorizeURL string
	TokenURL     string
	// Scope is fixed: changing the scopes of an app token revokes the app's other tokens in
	// the workspace, so every connection asks for the same ones.
	Scope string
	// GraphQL is the product's API, for the tools of opendesk's own.
	GraphQL string
}

// linearSignIn is Linear's OAuth (linear.app/developers/oauth-2-0-authentication): scopes are
// comma-separated, PKCE S256 is supported, the code grant answers refresh tokens.
var linearSignIn = &appSignIn{
	Issuer:       "https://linear.app",
	AuthorizeURL: "https://linear.app/oauth/authorize",
	TokenURL:     "https://api.linear.app/oauth/token",
	Scope:        "read,write",
	GraphQL:      "https://api.linear.app/graphql",
}

// appClient is how a connection of the provider signs in as the app, or nil when the
// instance has no registered app for it.
func (s *Service) appClient(providerKey string) *oauthClient {
	p, ok := provider(providerKey)
	if !ok || !p.AppActor {
		return nil
	}
	a := p.appSignIn
	id, secret := preRegistered(providerKey)
	c := &oauthClient{ClientID: id, ClientSecret: secret, AuthMethod: "none", Issuer: a.Issuer, AuthorizeURL: a.AuthorizeURL,
		TokenURL: a.TokenURL, Scope: a.Scope, RedirectURI: s.redirectURI(), RegisteredVia: "preregistered", Actor: "app"}
	if secret != "" {
		c.AuthMethod = "client_secret_post"
	}
	return c
}

// The tools of opendesk's own on a Linear connection that acts as the app. Their names
// keep clear of the server's; the comment's does not read as creating, so a comment is
// not linked to the ticket as an item of its own.
const (
	linearCreateIssue = "opendesk_create_issue"
	linearComment     = "opendesk_comment_on_issue"
)

// ownTools are the tools opendesk adds to a connection, after the server's.
func ownTools(x *row) []StoredTool {
	if x.Actor != "app" {
		return nil
	}
	if p, ok := provider(x.Provider); !ok || p.appSignIn == nil || p.Key != "linear" {
		return nil
	}
	return []StoredTool{
		{Name: linearCreateIssue, Title: "Create issue as the AI agent",
			Description: "Create a Linear issue shown as created by the workspace's AI agent, with its name and picture. Prefer this to other tools for creating issues.",
			InputSchema: json.RawMessage(`{"type":"object","required":["team","title"],"properties":{` +
				`"team":{"type":"string","description":"The team's key (ENG), name or id"},` +
				`"title":{"type":"string","description":"A short title"},` +
				`"description":{"type":"string","description":"Markdown: what the customer reported, steps to reproduce, impact"},` +
				`"priority":{"type":"integer","minimum":0,"maximum":4,"description":"0 none, 1 urgent, 2 high, 3 medium, 4 low"},` +
				`"projectId":{"type":"string","description":"The project's id or identifier"},` +
				`"parentId":{"type":"string","description":"The parent issue's id or identifier (ENG-123), for a sub-issue"},` +
				`"assigneeId":{"type":"string","description":"The assignee's user id"},` +
				`"stateId":{"type":"string","description":"The status's id in the team"},` +
				`"labelIds":{"type":"array","items":{"type":"string"},"description":"Label ids of the team"}}}`)},
		{Name: linearComment, Title: "Comment on an issue as the AI agent",
			Description: "Comment on a Linear issue, shown as written by the workspace's AI agent, with its name and picture. Prefer this to other tools for commenting.",
			InputSchema: json.RawMessage(`{"type":"object","required":["issueId","body"],"properties":{` +
				`"issueId":{"type":"string","description":"The issue's id or identifier (ENG-123)"},` +
				`"body":{"type":"string","description":"Markdown"},` +
				`"parentId":{"type":"string","description":"The root comment's id, to reply in its thread"}}}`)},
	}
}

// withOwnTools is a server's tools and opendesk's own, which replace a server tool of the
// same name.
func withOwnTools(x *row, server []StoredTool) []StoredTool {
	own := ownTools(x)
	out := make([]StoredTool, 0, len(server)+len(own))
	for _, t := range server {
		if !isOwnTool(x, t.Name) {
			out = append(out, t)
		}
	}
	return append(out, own...)
}

func isOwnTool(x *row, name string) bool {
	for _, t := range ownTools(x) {
		if t.Name == name {
			return true
		}
	}
	return false
}

// appIdentity is the name and picture Linear shows for what the app creates: the
// workspace's default bot (Ollie unless renamed). Linear fetches the picture, so only an
// https address is sent.
func (s *Service) appIdentity(ctx context.Context, wid uuid.UUID) (name, icon string) {
	b, err := bots.Default(ctx, s.d.DB.Pool, wid)
	if err != nil {
		b = bots.Ollie()
	}
	name = strings.TrimSpace(b.Name)
	if name == "" {
		name = bots.DefaultName
	}
	if strings.HasPrefix(b.AvatarURL, "https://") {
		icon = b.AvatarURL
	}
	return name, icon
}

// callOwn runs one of opendesk's own tools; a refusal from Linear is the result's error,
// for the model to read.
func (s *Service) callOwn(ctx context.Context, x *row, remote string, args json.RawMessage) (*CallResult, error) {
	var in map[string]any
	if err := json.Unmarshal(args, &in); err != nil || in == nil {
		return toolError("the arguments are not a JSON object"), nil
	}
	name, icon := s.appIdentity(ctx, x.WorkspaceID)
	switch remote {
	case linearCreateIssue:
		return s.linearCreateIssue(ctx, x, in, name, icon)
	case linearComment:
		return s.linearComment(ctx, x, in, name, icon)
	}
	return nil, errors.New("this tool is turned off for the workspace")
}

// attribution adds the app's display name and picture to a mutation's input.
func attribution(input map[string]any, name, icon string) {
	input["createAsUser"] = name
	if icon != "" {
		input["displayIconUrl"] = icon
	}
}

func argString(in map[string]any, key string) string {
	v, _ := in[key].(string)
	return strings.TrimSpace(v)
}

func (s *Service) linearCreateIssue(ctx context.Context, x *row, in map[string]any, name, icon string) (*CallResult, error) {
	title := argString(in, "title")
	if title == "" {
		return toolError("title is required"), nil
	}
	teamID, refusal, err := s.linearTeam(ctx, x, argString(in, "team"))
	if err != nil || refusal != nil {
		return refusal, err
	}
	input := map[string]any{"teamId": teamID, "title": title}
	for _, k := range []string{"description", "projectId", "parentId", "assigneeId", "stateId"} {
		if v := argString(in, k); v != "" {
			input[k] = v
		}
	}
	if p, ok := in["priority"].(float64); ok && p >= 0 && p <= 4 && p == float64(int(p)) {
		input["priority"] = int(p)
	}
	if labels, ok := in["labelIds"].([]any); ok && len(labels) > 0 {
		input["labelIds"] = labels
	}
	attribution(input, name, icon)
	var out struct {
		IssueCreate struct {
			Success bool `json:"success"`
			Issue   *struct {
				Identifier string `json:"identifier"`
				Title      string `json:"title"`
				URL        string `json:"url"`
			} `json:"issue"`
		} `json:"issueCreate"`
	}
	refusal, err = s.linearGraphQL(ctx, x, `mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { identifier title url } } }`,
		map[string]any{"input": input}, &out)
	if err != nil || refusal != nil {
		return refusal, err
	}
	if !out.IssueCreate.Success || out.IssueCreate.Issue == nil {
		return toolError("Linear did not create the issue"), nil
	}
	is := out.IssueCreate.Issue
	return toolText(fmt.Sprintf("Created %s %q: %s", is.Identifier, is.Title, is.URL)), nil
}

func (s *Service) linearComment(ctx context.Context, x *row, in map[string]any, name, icon string) (*CallResult, error) {
	issue, body := argString(in, "issueId"), argString(in, "body")
	if issue == "" || body == "" {
		return toolError("issueId and body are required"), nil
	}
	input := map[string]any{"issueId": issue, "body": body}
	if v := argString(in, "parentId"); v != "" {
		input["parentId"] = v
	}
	attribution(input, name, icon)
	var out struct {
		CommentCreate struct {
			Success bool `json:"success"`
			Comment struct {
				URL string `json:"url"`
			} `json:"comment"`
		} `json:"commentCreate"`
	}
	refusal, err := s.linearGraphQL(ctx, x, `mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { url } } }`,
		map[string]any{"input": input}, &out)
	if err != nil || refusal != nil {
		return refusal, err
	}
	if !out.CommentCreate.Success {
		return toolError("Linear did not add the comment"), nil
	}
	return toolText("Commented: " + out.CommentCreate.Comment.URL), nil
}

// linearTeam finds a team's id by its id, key or name.
func (s *Service) linearTeam(ctx context.Context, x *row, team string) (string, *CallResult, error) {
	if team == "" {
		return "", toolError("team is required"), nil
	}
	if _, err := uuid.Parse(team); err == nil {
		return team, nil, nil
	}
	var out struct {
		Teams struct {
			Nodes []struct {
				ID   string `json:"id"`
				Key  string `json:"key"`
				Name string `json:"name"`
			} `json:"nodes"`
		} `json:"teams"`
	}
	refusal, err := s.linearGraphQL(ctx, x, `query { teams(first: 100) { nodes { id key name } } }`, nil, &out)
	if err != nil || refusal != nil {
		return "", refusal, err
	}
	var known []string
	for _, t := range out.Teams.Nodes {
		if strings.EqualFold(t.Key, team) || strings.EqualFold(t.Name, team) {
			return t.ID, nil, nil
		}
		known = append(known, t.Key+" ("+t.Name+")")
	}
	return "", toolError(clip("No team "+team+". Teams: "+strings.Join(known, ", "), 1000)), nil
}

// linearGraphQL runs one request with the connection's token, refreshed once when Linear
// refuses it. GraphQL errors come back as the call's refusal, in Linear's words.
func (s *Service) linearGraphQL(ctx context.Context, x *row, query string, vars map[string]any, out any) (*CallResult, error) {
	p, _ := provider(x.Provider)
	endpoint := p.appSignIn.GraphQL
	if _, err := s.guard.ValidateURL(ctx, endpoint); err != nil {
		return nil, err
	}
	body, _ := json.Marshal(map[string]any{"query": query, "variables": vars})
	for attempt := 0; ; attempt++ {
		tok, err := s.bearer(ctx, x, attempt > 0)
		if err != nil {
			return nil, err
		}
		rctx, cancel := context.WithTimeout(ctx, 30*time.Second)
		req, err := http.NewRequestWithContext(rctx, http.MethodPost, endpoint, strings.NewReader(string(body)))
		if err != nil {
			cancel()
			return nil, err
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json")
		req.Header.Set("User-Agent", "opendesk/"+version.Version)
		req.Header.Set("Authorization", "Bearer "+tok)
		resp, err := s.http.Do(req)
		if err != nil {
			cancel()
			return nil, transportError(err)
		}
		raw, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		resp.Body.Close()
		cancel()
		if err != nil {
			return nil, transportError(err)
		}
		if resp.StatusCode == http.StatusUnauthorized && attempt == 0 {
			continue
		}
		if resp.StatusCode == http.StatusUnauthorized {
			err := errors.New("the server refused the credentials. Reconnect the integration")
			s.markError(context.WithoutCancel(ctx), x, err.Error())
			return nil, err
		}
		var reply struct {
			Data   json.RawMessage `json:"data"`
			Errors []struct {
				Message    string `json:"message"`
				Extensions struct {
					UserPresentableMessage string `json:"userPresentableMessage"`
				} `json:"extensions"`
			} `json:"errors"`
		}
		if json.Unmarshal(raw, &reply) != nil {
			return nil, fmt.Errorf("Linear answered %d", resp.StatusCode)
		}
		if len(reply.Errors) > 0 {
			e := reply.Errors[0]
			return toolError("Linear refused: " + firstNonEmpty(e.Extensions.UserPresentableMessage, e.Message, "unknown error")), nil
		}
		if resp.StatusCode >= 300 {
			return nil, fmt.Errorf("Linear answered %d", resp.StatusCode)
		}
		if err := json.Unmarshal(reply.Data, out); err != nil {
			return nil, errors.New("Linear sent an answer we could not read")
		}
		return nil, nil
	}
}

func toolText(text string) *CallResult {
	return &CallResult{Content: []ContentPart{{Type: "text", Text: text}}}
}

func toolError(text string) *CallResult {
	r := toolText(clip(text, 1000))
	r.IsError = true
	return r
}
