/**
 * KV Blob Store Processing

 *
 * The Agent protocol uses KV Blob Store to transfer large blocks of data:

 *   - Server → Client: kvServerMessage.setBlobArgs { blobId, blobData }
 *   - Client → Server: kvClientMessage.setBlobResult { id? }
 *
 * blobData is base64 encoded JSON, decoded into the standard LLM message format:

 *   { "role": "system", "content": "..." }
 *   { "role": "user", "content": "..." }
 *   { "role": "assistant", "content": [...] }
 */
import { createHash } from 'crypto';

function finalizeBlobData(blobData: string): { blobId: string; blobData: string } {
    const blobId = createHash('sha256').update(blobData).digest('base64');
    return { blobId, blobData };
}

/** Encode JSON object to blob (base64) and calculate blobId (sha256) */

export function encodeBlob(data: unknown): { blobId: string; blobData: string } {
    const json = JSON.stringify(data);
    return finalizeBlobData(Buffer.from(json).toString('base64'));
}

/** Encode protobuf/binary data to blob (base64) and calculate blobId (sha256).

 *  blobDataRaw retains the original bytes for kvMessage to be sent directly to the client (the client needs raw protobuf fromBinary when fork). */

export function encodeBinaryBlob(bytes: Uint8Array): { blobId: string; blobData: string; blobDataRaw: Uint8Array } {
    const { blobId, blobData } = finalizeBlobData(Buffer.from(bytes).toString('base64'));
    return { blobId, blobData, blobDataRaw: bytes };
}

/** Decode blob base64 → JSON */

export function decodeBlob(blobData: string): unknown {
    const json = Buffer.from(blobData, 'base64').toString('utf-8');
    return JSON.parse(json);
}

/** Construct system prompt blob */

export function buildSystemPromptBlob(modelId: string): { blobId: string; blobData: string } {
    return encodeBlob({
        role: 'system',
        content: `You are an AI coding assistant, powered by ${modelId}.\n\nYou operate in Cursor.\n\nYou are a coding agent that helps the USER with software engineering tasks.`,
    });
}

/** Construct user message blob */

export function buildUserMessageBlob(
    text: string,
    env?: { osVersion?: string; shell?: string; workspacePaths?: string[] },
): { blobId: string; blobData: string } {
    let content = '';

    if (env) {
        content += '<user_info>\n';
        if (env.osVersion) content += `OS Version: ${env.osVersion}\n`;
        if (env.shell) content += `Shell: ${env.shell}\n`;
        if (env.workspacePaths?.length) content += `Workspace Path: ${env.workspacePaths[0]}\n`;
        content += '</user_info>\n\n';
    }

    content += `<user_query>\n${text}\n</user_query>`;

    return encodeBlob({ role: 'user', content });
}
