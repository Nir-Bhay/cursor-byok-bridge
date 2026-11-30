/**
 * aiserver.v1.AuthService — Authentication service

 *
 * 13 methods:

 *   - GetEmail, GetUserMeta, EmailValid — user information

 *   - MarkPrivacy, SetPrivacyMode — privacy settings

 *   - GetSessionToken, CheckSessionToken — Session management

 *   - ListActiveSessions, RevokeSession — Multi-device management

 *   - GetCustomerId — Stripe customer ID

 *   - SwitchCmdKFraction — CmdK A/B test

 *   - DownloadUpdate — update download

 *   - ListJwtPublicKeys — JWT public keys

 *
 * Transport: backendUrl (api2.cursor.sh)
 */
import type { ConnectRouter } from '@connectrpc/connect';
import { AuthService } from '../../gen/aiserver_v1_pb';

export default (router: ConnectRouter) => {
    router.service(AuthService, {
        markPrivacy: async () => ({}),
    });
};
