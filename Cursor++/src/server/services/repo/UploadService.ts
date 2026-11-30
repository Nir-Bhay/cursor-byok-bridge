/**
 * aiserver.v1.UploadService — document/file upload service

 *
 * 9 methods:

 *   - UploadDocumentation, DeleteDocumentation — Document index upload/deletion

 *   - UploadDocumentationFile — Single file upload

 *   - GetUploadStatus, GetUploadedStatus — Upload status query

 *   - ListUploadedDocumentations — List of uploaded documents

 *   - UploadTextFile, UploadSitemapFile — text/sitemap upload

 *   - UploadUserAsset — User asset upload

 *
 * Transport: repoTransport (repoBackendUrl, repo42.cursor.sh)
 *   Without going through api2, BYOK does not intercept. Register as fallback.

 */
import type { ConnectRouter } from '@connectrpc/connect';
import { UploadService } from '../../gen/aiserver_v1_pb';

export default (router: ConnectRouter) => {
    router.service(UploadService, {});
};
