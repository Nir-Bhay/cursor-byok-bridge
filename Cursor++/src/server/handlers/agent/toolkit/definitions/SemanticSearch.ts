import { str, arr } from '../shared';
import type { ToolRegistryEntry } from '../types';

/**
 * SemanticSearch — semantic search tool

 *
 * Proto: semSearchToolCall (field 16)
 * Args: SemSearchToolArgs { query, target_directories[], explanation }
 * Result: SemSearchToolSuccess { results (XML string), code_results (bytes[]) }
 *
 * The client performs a semantic search using the local embedded index, returning matching code snippets.

 * Search results are returned in <search_result> XML format.

 * No dedicated exec channel — the client returns results directly in toolCallCompleted.

 */

const DESCRIPTION = `Search the codebase semantically. Use this when you want to find code by meaning rather than exact text matching. Returns relevant code snippets ranked by semantic similarity to your query.

Usage:
- Provide a natural language query describing what you're looking for
- Optionally specify target directories to narrow the search scope
- Results include file paths, line numbers, and code content
- Use this instead of Grep when you don't know the exact symbols or strings to search for`;

const ANTHROPIC = {
    name: 'SemanticSearch',
    description: DESCRIPTION,
    inputSchema: {
        type: 'object',
        required: ['query'],
        properties: {
            query: {
                type: 'string',
                description: 'Natural language search query describing what you are looking for.',
            },
            target_directories: {
                type: 'array',
                items: { type: 'string' },
                description: 'Optional list of absolute directory paths to search within. If not provided, searches the entire workspace.',
            },
            explanation: {
                type: 'string',
                description: 'Optional explanation for why this search is being performed.',
            },
        },
    },
};

const OPENAI = {
    name: 'SemanticSearch',
    description: DESCRIPTION,
    inputSchema: {
        type: 'object',
        required: ['query'],
        properties: {
            query: {
                type: 'string',
                description: 'Natural language search query describing what you are looking for.',
            },
            target_directories: {
                type: 'array',
                items: { type: 'string' },
                description: 'Optional list of absolute directory paths to search within.',
            },
            explanation: {
                type: 'string',
                description: 'Optional explanation for why this search is being performed.',
            },
        },
    },
};

const GEMINI = {
    name: 'SemanticSearch',
    description: DESCRIPTION,
    inputSchema: {
        type: 'OBJECT',
        required: ['query'],
        properties: {
            query: {
                type: 'STRING',
                description: 'Natural language search query describing what you are looking for.',
            },
            target_directories: {
                type: 'ARRAY',
                items: { type: 'STRING' },
                description: 'Optional list of absolute directory paths to search within.',
            },
            explanation: {
                type: 'STRING',
                description: 'Optional explanation for why this search is being performed.',
            },
        },
    },
};

export const SemanticSearchTool: ToolRegistryEntry = {
    canonicalName: 'SemanticSearch',
    aliases: ['SemanticSearch'],
    cursorToolType: 'semSearchToolCall',
    // No dedicated exec channel — the client performs the semantic search locally and returns the results directly

    execArgsType: null,
    llmToolByProvider: {
        anthropic: ANTHROPIC,
        openai: OPENAI,
        gemini: GEMINI,
    },
    buildStartedArgs: (input) => ({
        query: str(input.query),
        ...(Array.isArray(input.target_directories) && input.target_directories.length
            ? { targetDirectories: input.target_directories.map(String) }
            : {}),
        ...(typeof input.explanation === 'string' ? { explanation: input.explanation } : {}),
    }),
};
