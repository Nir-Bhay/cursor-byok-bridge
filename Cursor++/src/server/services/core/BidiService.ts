/**
 * aiserver.v1.BidiService — Bidi auxiliary service

 *
 * 1 method:

 *   - BidiAppend (unary) — Append messages to the bidi stream

 *     In SSE downgrade mode, the client sends AgentClientMessage through this method.

 *     The data field contains the base64 encoded serialized protobuf and requestId associated with the RunSSE stream.

 *
 * Transport: backendUrl (api2.cursor.sh)
 */
import type { ConnectRouter } from '@connectrpc/connect';
import { BidiService } from '../../gen/aiserver_v1_pb';
import { appendMessage } from '../../handlers/agent/session';
import { logger } from '../../logger';

export default (router: ConnectRouter) => {
    router.service(BidiService, {
        bidiAppend: async (req) => {
            const requestId = req.requestId?.requestId;
            const payload = req.data && req.data.length > 0
                ? req.data
                : req.dataBinary && req.dataBinary.length > 0
                    ? req.dataBinary
                    : null;
            if (requestId && payload) {
                logger.info({
                    requestId,
                    encoding: typeof payload === 'string' ? 'hex' : 'binary',
                    dataLen: payload.length,
                    seqno: Number(req.appendSeqno),
                }, '[SVC] BidiAppend');
                appendMessage(requestId, payload);
            } else {
                logger.warn({
                    hasRequestId: !!requestId,
                    hasData: !!(req.data && req.data.length > 0),
                    hasDataBinary: !!(req.dataBinary && req.dataBinary.length > 0),
                }, '[SVC] BidiAppend missing fields');
            }
            return {};
        },
    });
};
