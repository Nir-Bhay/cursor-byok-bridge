/**
 * aiserver.v1.RepositoryService — code repository indexing service

 *
 * 19 methods:

 *   - FastRepoInitHandshake (unary) — warehouse initialization handshake

 *   - SemSearchFast (unary) — semantic search (→ http2RepoTransport)

 *   - TriggerReindex (unary) — trigger reindexing

 *   - GetRepoInfo, GetRepoSyncStatus — warehouse status

 *   - StreamRegisterRepos (server_streaming) — Register warehouse streams

 *   - StreamFastRepoInit (server_streaming) — fast initialization of streams

 *   - ListRepoFiles, GetFileMetadata — file lists/metadata

 *   - Wait

 *
 * Transport: repoTransport (repoBackendUrl, repo42.cursor.sh)
 *   Without going through api2, BYOK does not intercept. Register as fallback.

 */
import type { ConnectRouter } from '@connectrpc/connect';
import { RepositoryService } from '../../gen/aiserver_v1_pb';

export default (router: ConnectRouter) => {
    router.service(RepositoryService, {});
};
