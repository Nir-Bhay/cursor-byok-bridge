/**
 * aiserver.v1.BackgroundComposerService — Cloud Agent Service

 *
 * 105 method, Cursor Cloud Agent (Background Composer / Bug Bot):

 *   - Life cycle: ListBackgroundComposers, Start, Pause, Resume, Archive, Fetch

 *   - Conversations: AttachBackgroundComposer (stream), StreamConversation, StreamInteractionUpdates

 *   - PR management: MakePR, OpenPR, GetPullRequest*, MergePullRequest

 *   - Environment: SetPersonalEnvironmentJson, PublishEnvironment, ListTeamEnvironments

 *   - GitHub: GetGithubAccessTokenForRepos, RefreshGithubAccessToken
 *   - Pod/Snapshot: CreatePod, AttachPod, CreateSnapshot, GetSnapshotInfo

 *   - Artifacts: ListArtifacts, GetArtifact, StreamArtifact

 *   - Slack/GitHub/Linear integration: StartSlackStreamingForFollowup, etc.

 *
 * Transport: bcProxyTransport (bcProxyUrl)
 *   Some methods (listBackgroundComposerSecrets etc.) → backgroundComposerProxyTransport

 *
 * NOTE: This service requires a remote VM/sandbox environment and is beyond BYOK scope

 */
import type { ConnectRouter } from '@connectrpc/connect';
import { BackgroundComposerService } from '../../gen/aiserver_v1_pb';

export default (router: ConnectRouter) => {
    router.service(BackgroundComposerService, {
        // When CloudAgentRepository is started, it will call listBackgroundComposers to obtain the cloud agent list.

        // There is no cloud agent in BYOK mode, and an empty list is returned to eliminate invalid_argument errors.

        listBackgroundComposers: async () => ({ composers: [], didLoadStatus: true }),
        listDetailedBackgroundComposers: async () => ({ composers: [] }),
        fetchBackgroundComposer: async () => ({}),
        getBackgroundComposerInfo: async () => ({}),
        getBackgroundComposerStatus: async () => ({}),
        getBackgroundComposerUserSettings: async () => ({}),
        getMachine: async () => ({}),
        listTeamEnvironments: async () => ({ environments: [] }),
        listPersonalEnvironments: async () => ({ environments: [] }),
        listPendingFollowups: async () => ({ pendingFollowups: [] }),
    });
};
