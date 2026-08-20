import { describe, expect, it } from 'vitest';
import { correctTranscript } from '@ic/core';

describe('deterministic transcript correction', () => {
  it('fixes the exact misfire the user hit', () => {
    // From a real session: "Explain me about Langrath architecture please."
    expect(correctTranscript('Explain me about Langrath architecture please.')).toBe(
      'Explain me about LangGraph architecture please.',
    );
    expect(correctTranscript('Tell me about Langrath architecture')).toBe(
      'Tell me about LangGraph architecture',
    );
  });

  it('normalises common spacing manglings', () => {
    expect(correctTranscript('using lang graph and lang chain')).toBe('using LangGraph and LangChain');
    expect(correctTranscript('a quadrant vector store')).toBe('a Qdrant vector store');
    expect(correctTranscript('deploy on kubernetes with fast api')).toBe(
      'deploy on Kubernetes with FastAPI',
    );
    expect(correctTranscript('store it in postgres')).toBe('store it in PostgreSQL');
  });

  it('is case-insensitive but writes the canonical casing', () => {
    expect(correctTranscript('LANGGRAPH and PgVector')).toBe('LangGraph and pgvector');
  });

  it('leaves ordinary words untouched', () => {
    const plain = 'How would you evaluate retrieval quality in production?';
    expect(correctTranscript(plain)).toBe(plain);
  });

  it('does not loop or double-apply', () => {
    // A correct term must survive the pass unchanged, not get re-mangled.
    expect(correctTranscript('LangGraph')).toBe('LangGraph');
    expect(correctTranscript(correctTranscript('langrath'))).toBe('LangGraph');
  });
});
