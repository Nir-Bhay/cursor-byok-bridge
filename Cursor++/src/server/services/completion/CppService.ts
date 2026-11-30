/**
 * aiserver.v1.CppService — Tab completion service (Cursor Prediction Provider)

 *
 * 5 methods:

 *   - AvailableModels (unary) — Tab completion for list of available models (cursor-small/fast)

 *   - MarkCppForEval (unary) — mark completion for evaluation

 *   - StreamHoldCpp (server_streaming) — holds completion stream

 *   - RecordCppFate (unary) — Record completion acceptance/rejection

 *   - AddTabRequestToEval (unary) — Add a Tab request to the evaluation

 *
 * Transport: backendUrl (api2.cursor.sh)
 *   Note: The actual completion reasoning is AiService.streamCpp → geoCppTransport (gcpp.cursor.sh),

 *   CppService only handles configuration and evaluation records

 */
import type { ConnectRouter } from '@connectrpc/connect';
import { CppService } from '../../gen/aiserver_v1_pb';

export default (router: ConnectRouter) => {
    router.service(CppService, {
        availableModels: async () => ({ models: ['fast'], defaultModel: 'fast' }),
    });
};
