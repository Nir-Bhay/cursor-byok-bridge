/**
 * aiserver.v1.NetworkService — Network status service

 *
 * 2 methods:

 *   - IsConnected (unary) — Check the connection status with the server

 *   - GetPublicIp (unary) — Get the client’s public IP

 *
 * Transport: backendUrl (api2.cursor.sh)
 *
 * BYOK: IsConnected returns an empty message (proto3 default value is connected)

 */
import type { ConnectRouter } from '@connectrpc/connect';
import { NetworkService } from '../../gen/aiserver_v1_pb';

export default (router: ConnectRouter) => {
    router.service(NetworkService, {
        isConnected: async () => ({}),
    });
};
