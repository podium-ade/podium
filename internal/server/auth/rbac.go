package auth

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"github.com/podium-ade/podium/internal/access"
	"github.com/podium-ade/podium/internal/proto/podium/agent/v1/agentv1connect"
	"github.com/podium-ade/podium/internal/proto/podium/v1/podiumv1connect"
	"github.com/podium-ade/podium/internal/server/store"
	"github.com/podium-ade/podium/internal/transport"
)

// artifactDownloadPrefix is api.ArtifactDownloadPrefix, duplicated so this package does
// not import the API. Downloading is reading a task's output, so it asks for tasks:view.
const artifactDownloadPrefix = "/artifacts/"

// catalog is what each Connect procedure on podium-server requires of a KindUser after the
// instance is claimed: a permission (internal/access), a built-in role, or only that they
// are signed in. KindLocalToken, KindAgent, and KindNode skip it entirely.
//
// signedIn is for what is the caller's own — their secrets, model keys, MCP servers,
// personalities, GitHub account, read marks — and for the lists a chat needs to be started
// at all. The handler then decides whose rows they get. A permission is for a part of the
// product somebody can be kept out of; the Roles screen grants it.
//
// An unclassified path requires a built-in admin: a new mutation is not accidentally public.
// TestCatalogCoversEveryServerProcedure fails if a procedure is missing here.
var catalog = map[string]rule{
	podiumv1connect.IdentityServiceWhoAmIProcedure: public(),
	podiumv1connect.IdentityServiceClaimProcedure:  public(),

	podiumv1connect.UserServiceListUsersProcedure:   view(access.Members),
	podiumv1connect.UserServiceSetUserRoleProcedure: ownerOnly(),
	// Reading the roles is reading Members. Changing them, and who holds them, is the owner's,
	// as changing a built-in role always was: no role can grant it.
	podiumv1connect.UserServiceListRolesProcedure:          view(access.Members),
	podiumv1connect.UserServiceCreateRoleProcedure:         ownerOnly(),
	podiumv1connect.UserServiceUpdateRoleProcedure:         ownerOnly(),
	podiumv1connect.UserServiceDeleteRoleProcedure:         ownerOnly(),
	podiumv1connect.UserServiceSetUserCustomRolesProcedure: ownerOnly(),
	// Which roles may run a playbook: anybody signed in may read it, as the playbook screen
	// says who can run it; admins and owners decide it. Another login's scope is the
	// conductor's alone (the handler refuses everyone else, who skips this table).
	podiumv1connect.UserServiceListPlaybookAccessProcedure: signedIn(),
	podiumv1connect.UserServiceSetPlaybookAccessProcedure:  adminOnly(),
	// Who outside Podium may run a playbook, and as which service account, is the same call.
	podiumv1connect.UserServiceSetPlaybookOutsidersProcedure: adminOnly(),
	podiumv1connect.UserServiceGetPlaybookScopeProcedure:     ownerOnly(),
	// Service accounts are read with Members. Admins and owners make, change and delete them;
	// the roles one holds are SetUserCustomRoles', an owner's. The conductor alone looks one
	// up by login (the handler refuses everyone else).
	podiumv1connect.UserServiceListServiceAccountsProcedure:  view(access.Members),
	podiumv1connect.UserServiceCreateServiceAccountProcedure: adminOnly(),
	podiumv1connect.UserServiceUpdateServiceAccountProcedure: adminOnly(),
	podiumv1connect.UserServiceDeleteServiceAccountProcedure: adminOnly(),
	podiumv1connect.UserServiceGetServiceAccountProcedure:    ownerOnly(),

	podiumv1connect.TaskServiceCreateTaskProcedure:          edit(access.Tasks),
	podiumv1connect.TaskServiceGetTaskProcedure:             view(access.Tasks),
	podiumv1connect.TaskServiceListTasksProcedure:           view(access.Tasks),
	podiumv1connect.TaskServiceCancelTaskProcedure:          edit(access.Tasks),
	podiumv1connect.TaskServiceInjectTaskProcedure:          edit(access.Tasks),
	podiumv1connect.TaskServiceReleasePreviewProcedure:      edit(access.Tasks),
	podiumv1connect.TaskServiceCreateDesktopTicketProcedure: edit(access.Tasks),
	podiumv1connect.TaskServiceStreamTaskEventsProcedure:    view(access.Tasks),

	podiumv1connect.ArtifactServiceListArtifactsProcedure:  view(access.Tasks),
	podiumv1connect.ArtifactServiceGetArtifactURLProcedure: view(access.Tasks),

	podiumv1connect.NodeAdminServiceListNodesProcedure:             view(access.Compute),
	podiumv1connect.NodeAdminServiceCreateEnrollmentTokenProcedure: edit(access.Compute),
	podiumv1connect.NodeAdminServiceRekeyNodeProcedure:             edit(access.Compute),
	podiumv1connect.NodeAdminServiceDrainNodeProcedure:             edit(access.Compute),
	podiumv1connect.NodeAdminServiceUndrainNodeProcedure:           edit(access.Compute),
	podiumv1connect.NodeAdminServiceSetNodeSlotsProcedure:          edit(access.Compute),
	podiumv1connect.NodeAdminServiceSetNodeLabelsProcedure:         edit(access.Compute),
	podiumv1connect.NodeAdminServiceDeleteNodeProcedure:            edit(access.Compute),

	// NodeService is the worker protocol. KindNode bypasses this map; a browser
	// hitting it is an accident and is treated as infra.
	podiumv1connect.NodeServiceEnrollProcedure:                    adminOnly(),
	podiumv1connect.NodeServiceStreamProcedure:                    adminOnly(),
	podiumv1connect.NodeServiceUploadArtifactProcedure:            adminOnly(),
	podiumv1connect.NodeServiceUploadWorkspaceSnapshotProcedure:   adminOnly(),
	podiumv1connect.NodeServiceDownloadWorkspaceSnapshotProcedure: adminOnly(),
	podiumv1connect.NodeServiceGetSandboxSnapshotProcedure:        adminOnly(),
	podiumv1connect.NodeServicePutSandboxSnapshotProcedure:        adminOnly(),

	// Anybody signed in may write their own secret. The handler refuses a global write from
	// anyone without secrets:edit. KindAgent and the dev token skip this map and are checked
	// in the handler too.
	podiumv1connect.SecretServiceListSecretsProcedure:  signedIn(),
	podiumv1connect.SecretServiceSetSecretProcedure:    signedIn(),
	podiumv1connect.SecretServiceDeleteSecretProcedure: signedIn(),
	// The handler refuses everyone but the conductor, which skips this table.
	podiumv1connect.SecretServiceReadSecretProcedure: ownerOnly(),
	// The conductor writing a person's sharing decisions to audit_log. The handler refuses
	// everyone but the conductor, which skips this table; the owner role only keeps a person
	// from even reaching it.
	podiumv1connect.AuditServiceRecordAuditProcedure: ownerOnly(),
	// Reading audit_log: who changed roles, access, service accounts and secrets.
	podiumv1connect.AuditServiceListAuditLogProcedure: adminOnly(),

	podiumv1connect.RegistryServiceListRegistriesProcedure: view(access.Compute),
	podiumv1connect.RegistryServiceSetRegistryProcedure:    edit(access.Compute),
	podiumv1connect.RegistryServiceDeleteRegistryProcedure: edit(access.Compute),

	podiumv1connect.SnapshotServiceListSnapshotsProcedure:               view(access.Compute),
	podiumv1connect.SnapshotServiceDeleteSnapshotProcedure:              edit(access.Compute),
	podiumv1connect.SnapshotServiceSetSnapshotRetentionProcedure:        edit(access.Compute),
	podiumv1connect.SnapshotServiceListSandboxSnapshotsProcedure:        view(access.Compute),
	podiumv1connect.SnapshotServiceDeleteSandboxSnapshotsProcedure:      edit(access.Compute),
	podiumv1connect.SnapshotServiceSetSandboxSnapshotRetentionProcedure: edit(access.Compute),

	podiumv1connect.SandboxProviderServiceListSandboxProvidersProcedure:  view(access.Compute),
	podiumv1connect.SandboxProviderServiceSetSandboxProviderProcedure:    edit(access.Compute),
	podiumv1connect.SandboxProviderServiceDeleteSandboxProviderProcedure: edit(access.Compute),

	podiumv1connect.OrganizationServiceGetOrganizationProcedure:    signedIn(),
	podiumv1connect.OrganizationServiceUpdateOrganizationProcedure: edit(access.Organization),

	agentv1connect.AgentServiceListSessionsProcedure:      view(access.Chat),
	agentv1connect.AgentServiceGetSessionProcedure:        view(access.Chat),
	agentv1connect.AgentServiceListTurnsProcedure:         view(access.Chat),
	agentv1connect.AgentServiceGetUsageProcedure:          view(access.Usage),
	agentv1connect.AgentServiceListUsageRowsProcedure:     view(access.Usage),
	agentv1connect.AgentServiceGetSettingsProcedure:       signedIn(),
	agentv1connect.AgentServiceGetRunsOnProcedure:         signedIn(),
	agentv1connect.AgentServiceListAgentsProcedure:        signedIn(),
	agentv1connect.AgentServiceListMemoriesProcedure:      view(access.Memory),
	agentv1connect.AgentServiceSearchMemoriesProcedure:    view(access.Memory),
	agentv1connect.AgentServiceGetMemorySettingsProcedure: view(access.Memory),
	agentv1connect.AgentServiceListPlaybooksProcedure:     signedIn(),
	agentv1connect.AgentServiceGetProfileProcedure:        signedIn(),
	// The raw file is the Assistant source editor. Everybody keeps GetProfile because the
	// playbook screen reads it; only assistants:edit gets the file.
	agentv1connect.AgentServiceGetProfileFileProcedure:    edit(access.Assistants),
	agentv1connect.AgentServiceListSkillsProcedure:        signedIn(),
	agentv1connect.AgentServiceListMcpServersProcedure:    signedIn(),
	agentv1connect.AgentServiceListSlackChannelsProcedure: view(access.Channels),
	agentv1connect.AgentServiceListLinearCatalogProcedure: signedIn(),
	agentv1connect.AgentServiceCreateChatProcedure:        edit(access.Chat),
	agentv1connect.AgentServiceListChatsProcedure:         view(access.Chat),
	agentv1connect.AgentServiceBrowseChatsProcedure:       view(access.Chat),
	// The Linear view: the conductor lists a member only the issues they touched, and an admin
	// or owner (X-Podium-Infra) every one.
	agentv1connect.AgentServiceListWorkItemsProcedure: view(access.Issues),
	// A chat's ticket chips and an issue conversation's panel: the conductor shows a member an
	// issue only when they could see it in Linear, and the panel only to a reader of the chat.
	agentv1connect.AgentServiceGetLinearIssuesProcedure:            view(access.Issues),
	agentv1connect.AgentServiceGetLinearIssueConversationProcedure: view(access.Issues),
	// A personality is one member's voice. The handler refuses a row whose login is
	// not the caller, so member is the gate and ownership is the check.
	agentv1connect.AgentServiceListPersonalitiesProcedure: signedIn(),
	agentv1connect.AgentServiceCreatePersonalityProcedure: signedIn(),
	agentv1connect.AgentServiceUpdatePersonalityProcedure: signedIn(),
	agentv1connect.AgentServiceDeletePersonalityProcedure: signedIn(),
	agentv1connect.AgentServiceRenameChatProcedure:        edit(access.Chat),
	agentv1connect.AgentServiceDeleteChatProcedure:        edit(access.Chat),
	agentv1connect.AgentServiceSendChatMessageProcedure:   edit(access.Chat),
	// Retrying a delivery re-sends what the bot already said, where it was owed; the
	// conductor checks the caller can read the chat.
	agentv1connect.AgentServiceRetryChatDeliveryProcedure: edit(access.Chat),
	// Phase 4: a member takes back their own queued turn (the store matches the login),
	// stops the answer in a chat they may write (the handler checks), and looks people up
	// for the composer's @-mention list.
	agentv1connect.AgentServiceCancelQueuedTurnProcedure: edit(access.Chat),
	agentv1connect.AgentServiceCancelChatTurnProcedure:   edit(access.Chat),
	agentv1connect.AgentServiceSearchMembersProcedure:    signedIn(),
	// Phase 5: sharing. Any member may share a chat they own, leave one they are in, keep
	// their own read marks and read their own inbox; the conductor answers who owns what
	// (chat_role), so the member role here is only "a signed-in person".
	agentv1connect.AgentServiceGetChatSharingProcedure:        view(access.Chat),
	agentv1connect.AgentServiceUpdateChatSharingProcedure:     edit(access.Chat),
	agentv1connect.AgentServiceShareChatProcedure:             edit(access.Chat),
	agentv1connect.AgentServiceUnshareChatProcedure:           edit(access.Chat),
	agentv1connect.AgentServiceLeaveChatProcedure:             signedIn(),
	agentv1connect.AgentServiceMarkChatReadProcedure:          signedIn(),
	agentv1connect.AgentServiceSetChatWatchedProcedure:        signedIn(),
	agentv1connect.AgentServiceSetChatRailHiddenProcedure:     signedIn(),
	agentv1connect.AgentServiceListNotificationsProcedure:     signedIn(),
	agentv1connect.AgentServiceMarkNotificationsReadProcedure: signedIn(),
	agentv1connect.AgentServiceStreamChatProcedure:            view(access.Chat),
	// Paging back through a chat's history is reading it, as StreamChat is: member is the
	// gate, and the conductor checks the caller may read that chat.
	agentv1connect.AgentServiceListChatMessagesProcedure:      view(access.Chat),
	agentv1connect.AgentServiceAttachChatPullRequestProcedure: edit(access.Chat),
	agentv1connect.AgentServiceDetachChatPullRequestProcedure: edit(access.Chat),
	// Routines: any member keeps their own, and the conductor answers only for routines the
	// caller owns (another person's is not found), so member is the gate and ownership is the
	// check, as for personalities. A system routine is the conductor's to refuse: it checks
	// the infra header the proxy sets for admins and owners.
	agentv1connect.AgentServiceListRoutinesProcedure:         view(access.Routines),
	agentv1connect.AgentServiceGetRoutineProcedure:           view(access.Routines),
	agentv1connect.AgentServiceCreateRoutineProcedure:        edit(access.Routines),
	agentv1connect.AgentServiceUpdateRoutineProcedure:        edit(access.Routines),
	agentv1connect.AgentServiceDeleteRoutineProcedure:        edit(access.Routines),
	agentv1connect.AgentServicePauseRoutineProcedure:         edit(access.Routines),
	agentv1connect.AgentServiceResumeRoutineProcedure:        edit(access.Routines),
	agentv1connect.AgentServiceRunRoutineNowProcedure:        edit(access.Routines),
	agentv1connect.AgentServiceResetRoutineStateProcedure:    edit(access.Routines),
	agentv1connect.AgentServiceResolveRoutineNoteProcedure:   edit(access.Routines),
	agentv1connect.AgentServiceListRoutineRunsProcedure:      view(access.Routines),
	agentv1connect.AgentServiceListRoutineRevisionsProcedure: view(access.Routines),
	agentv1connect.AgentServiceCancelRoutineRunProcedure:     edit(access.Routines),
	agentv1connect.AgentServiceGetRoutineLimitsProcedure:     view(access.Routines),
	// Reminders are each person's own, and the conductor answers only for the caller's;
	// nobody, an admin included, reads another person's. They sit in the Routines area:
	// scheduled things of one's own, whose follow-ups share the routines' spend cap.
	agentv1connect.AgentServiceListRemindersProcedure:      view(access.Routines),
	agentv1connect.AgentServiceCreateReminderProcedure:     edit(access.Routines),
	agentv1connect.AgentServiceCancelReminderProcedure:     edit(access.Routines),
	agentv1connect.AgentServiceRescheduleReminderProcedure: edit(access.Routines),
	agentv1connect.AgentServiceSetReminderPrefsProcedure:   edit(access.Routines),
	// Every person's routines as metadata, and the per-person limits: admins.
	agentv1connect.AgentServiceListMemberRoutinesProcedure: adminOnly(),
	agentv1connect.AgentServiceSetRoutineLimitsProcedure:   adminOnly(),
	// Who a turn acts as: anyone reads it, so they know whose Linear their turn uses;
	// connections:edit sets it.
	agentv1connect.AgentServiceGetIdentityPolicyProcedure: signedIn(),
	agentv1connect.AgentServiceSetIdentityPolicyProcedure: edit(access.Connections),

	agentv1connect.AgentServiceSetRunsOnProcedure: edit(access.Compute),
	// Anybody saves their own model credential; the conductor refuses a global write from
	// anyone without models:edit, the same split as the MCP registry and mcp:edit.
	agentv1connect.AgentServiceSetProviderKeyProcedure:             signedIn(),
	agentv1connect.AgentServiceClearProviderKeyProcedure:           signedIn(),
	agentv1connect.AgentServiceStartProviderOAuthProcedure:         signedIn(),
	agentv1connect.AgentServicePollProviderOAuthProcedure:          signedIn(),
	agentv1connect.AgentServiceDeleteMemoryProcedure:               edit(access.Memory),
	agentv1connect.AgentServiceSetMemorySettingsProcedure:          edit(access.Memory),
	agentv1connect.AgentServiceSetMemoryEnabledProcedure:           edit(access.Memory),
	agentv1connect.AgentServiceUpdateProfileProcedure:              edit(access.Assistants),
	agentv1connect.AgentServiceUpdateProfileFileProcedure:          edit(access.Assistants),
	agentv1connect.AgentServiceReloadProfileDirProcedure:           edit(access.Assistants),
	agentv1connect.AgentServiceCreatePlaybookProcedure:             edit(access.Playbooks),
	agentv1connect.AgentServiceUpdatePlaybookProcedure:             edit(access.Playbooks),
	agentv1connect.AgentServiceDeletePlaybookProcedure:             edit(access.Playbooks),
	agentv1connect.AgentServiceUploadSkillProcedure:                edit(access.Skills),
	agentv1connect.AgentServiceSetSkillEnabledProcedure:            edit(access.Skills),
	agentv1connect.AgentServiceDeleteSkillProcedure:                edit(access.Skills),
	agentv1connect.AgentServiceCreateMcpServerProcedure:            signedIn(),
	agentv1connect.AgentServiceUpdateMcpServerProcedure:            signedIn(),
	agentv1connect.AgentServiceDeleteMcpServerProcedure:            signedIn(),
	agentv1connect.AgentServiceSetMcpServerTokenProcedure:          signedIn(),
	agentv1connect.AgentServiceClearMcpServerTokenProcedure:        signedIn(),
	agentv1connect.AgentServiceStartMcpOAuthProcedure:              signedIn(),
	agentv1connect.AgentServiceCompleteMcpOAuthProcedure:           signedIn(),
	agentv1connect.AgentServiceGetGitHubAccountProcedure:           signedIn(),
	agentv1connect.AgentServiceStartGitHubOAuthProcedure:           signedIn(),
	agentv1connect.AgentServiceCompleteGitHubOAuthProcedure:        signedIn(),
	agentv1connect.AgentServiceDisconnectGitHubAccountProcedure:    signedIn(),
	agentv1connect.AgentServiceSetSlackChannelDescriptionProcedure: edit(access.Channels),

	// GitHub, Slack and Linear live under Settings → Connections. Hints are still credentials.
	agentv1connect.AgentServiceGetConnectionsProcedure:        edit(access.Connections),
	agentv1connect.AgentServiceSetSlackConnectionProcedure:    edit(access.Connections),
	agentv1connect.AgentServiceClearSlackConnectionProcedure:  edit(access.Connections),
	agentv1connect.AgentServiceSetGitHubConnectionProcedure:   edit(access.Connections),
	agentv1connect.AgentServiceClearGitHubConnectionProcedure: edit(access.Connections),
	agentv1connect.AgentServiceSetLinearConnectionProcedure:   edit(access.Connections),
	agentv1connect.AgentServiceClearLinearConnectionProcedure: edit(access.Connections),
}

// ruleKind is what a rule asks of the caller.
type ruleKind int8

const (
	// rulePublic asks nothing: WhoAmI and Claim, which a person needs before any role.
	rulePublic ruleKind = iota
	// ruleSignedIn asks only that the caller is a person who got past sign-in.
	ruleSignedIn
	// rulePermission asks for an area at a level.
	rulePermission
	// ruleAdmin asks for the built-in admin or owner role.
	ruleAdmin
	// ruleOwner asks for the built-in owner role.
	ruleOwner
)

// rule is one catalog entry.
type rule struct {
	kind  ruleKind
	area  access.Area
	level access.Level
}

func public() rule            { return rule{kind: rulePublic} }
func signedIn() rule          { return rule{kind: ruleSignedIn} }
func adminOnly() rule         { return rule{kind: ruleAdmin} }
func ownerOnly() rule         { return rule{kind: ruleOwner} }
func view(a access.Area) rule { return rule{kind: rulePermission, area: a, level: access.View} }
func edit(a access.Area) rule { return rule{kind: rulePermission, area: a, level: access.Edit} }

// allows reports whether a caller with this access satisfies the rule.
func (r rule) allows(a store.Access) bool {
	switch r.kind {
	case rulePublic, ruleSignedIn:
		return true
	case rulePermission:
		return a.Permissions.Allows(r.area, r.level)
	case ruleAdmin:
		return a.IsAdmin()
	case ruleOwner:
		return a.IsOwner()
	default:
		return false
	}
}

// refusal is what the caller is told they lack.
func (r rule) refusal() string {
	switch r.kind {
	case rulePermission:
		return fmt.Sprintf("this action needs %s access to %s; ask an owner for a role that gives it", r.level, r.area)
	case ruleOwner:
		return "this action requires the owner role"
	default:
		return "this action requires the admin role"
	}
}

// accessView is what RestrictRBAC reads about the caller. *store.Store satisfies it.
type accessView interface {
	instanceView
	UserAccess(context.Context, string) (store.Access, error)
}

// RestrictRBAC forbids a person (KindUser: a Tailscale login or a Google session) from
// procedures their roles do not allow, once the instance is claimed, whichever way they signed
// in. Nodes, the local token, and the conductor are not people and are not gated.
func RestrictRBAC(st accessView, next http.Handler) http.Handler {
	if st == nil {
		return next
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id, ok := transport.From(r.Context())
		if !ok || id.Kind != transport.KindUser {
			next.ServeHTTP(w, r)
			return
		}
		_, err := st.GetInstance(r.Context())
		if errors.Is(err, store.ErrNotFound) {
			next.ServeHTTP(w, r)
			return
		}
		if err != nil {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		need := requiredRule(r.URL.Path)
		if need.kind == rulePublic {
			next.ServeHTTP(w, r)
			return
		}
		caller, err := st.UserAccess(r.Context(), id.Login)
		if err != nil {
			// A database blip must not open anything up, and must not read as "you lack a role"
			// either: the person did nothing wrong.
			http.Error(w, "could not check what you may do; try again", http.StatusServiceUnavailable)
			return
		}
		if need.allows(caller) {
			next.ServeHTTP(w, r)
			return
		}
		http.Error(w, need.refusal(), http.StatusForbidden)
	})
}

func requiredRule(path string) rule {
	if strings.HasPrefix(path, artifactDownloadPrefix) {
		return view(access.Tasks)
	}
	if r, ok := catalog[path]; ok {
		return r
	}
	return adminOnly()
}
