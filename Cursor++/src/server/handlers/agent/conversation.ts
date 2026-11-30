/**
 * Conversation History Management — KV Blob Store Protocol

 *
 * Follow the official Cursor protocol and maintain the conversation history by interacting with the client through KV Blob Store:

 *
 * First round (conversationState.turns = []):

 *   Server constructs system/user blob → sends setBlobArgs → Client stores → replies setBlobResult

 *   After LLM responds, Server constructs assistant blob → sends setBlobArgs → Client stores

 *   Server returns all blobIds in checkpoint as rootPromptMessagesJson

 *
 * Second round + (conversationState.turns = [blobId1, blobId2, ...]):

 *   Server sends getBlobArgs request to retrieve each blob

 *   Client returns blob content through getBlobResult

 *   Server decodes all blobs → rebuilds messages array

 *   Append current user message → call LLM

 *
 * Blob format (base64 encoded JSON):

 *   { "role": "system", "content": "..." }
 *   { "role": "user", "content": "..." }
 *   { "role": "assistant", "content": [...] | "..." }
 */
import type { LLMMessage, LLMContentBlock } from '../llm/types';
import { logger } from '../../logger';

/** Decode from blob JSON to LLMMessage */

export function blobToMessage(blobData: Uint8Array): LLMMessage | null {
    try {
        const json = Buffer.from(blobData).toString('utf-8');
        const obj = JSON.parse(json);
        return {
            role: obj.role,
            content: obj.content,
        };
    } catch (e) {
        logger.warn({ error: (e as Error).message }, '[SESSION] failed to decode blob to message');
        return null;
    }
}

/** Encode LLMMessage into blob data */

export function messageToBlob(msg: { role: string; content: string | LLMContentBlock[] }): Uint8Array {
    const json = JSON.stringify(msg);
    return new TextEncoder().encode(json);
}

/**
 * Rebuild conversation messages array from blob list

 *
 * @param blobs - Contents of getBlobResult returned by Client, in turns order

 * @returns LLMMessage array

 */
export function rebuildMessagesFromBlobs(blobs: Uint8Array[]): LLMMessage[] {
    const messages: LLMMessage[] = [];
    for (const blobData of blobs) {
        const msg = blobToMessage(blobData);
        if (msg) {
            messages.push(msg);
        }
    }
    logger.debug({ count: messages.length, roles: messages.map(m => m.role) }, '[SESSION] rebuilt messages from blobs');
    return messages;
}
