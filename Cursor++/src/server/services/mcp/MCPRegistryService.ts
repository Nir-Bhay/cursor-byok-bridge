/**
 * aiserver.v1.MCPRegistryService — MCP server registry

 *
 * 1 method:

 *   - GetKnownServers (unary) — Get a list of known MCP servers

 *     Cursor is used to discover and display available MCP (Model Context Protocol) servers

 *
 * Transport: backendUrl (api2.cursor.sh)
 *
 * BYOK: Returns an empty list (the user configures the MCP server through local .cursor/mcp.json)

 */
import type { ConnectRouter } from '@connectrpc/connect';
import { MCPRegistryService } from '../../gen/aiserver_v1_pb';

export default (router: ConnectRouter) => {
    router.service(MCPRegistryService, {
        getKnownServers: async () => ({}),
    });
};
