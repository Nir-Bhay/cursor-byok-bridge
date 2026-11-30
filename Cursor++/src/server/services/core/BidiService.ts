/**
 * aiserver.v1.BidiService — Bidi 辅助服务
 *
 * 1 方法:
 *   - BidiAppend (unary) — 向 bidi 流追加消息
 *     SSE 降级模式下，客户端通过此方法发送 AgentClientMessage，
 *     data 字段包含 base64 编码的序列化 protobuf，requestId 关联到 RunSSE 流。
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
