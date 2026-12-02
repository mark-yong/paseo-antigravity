import type { StagedRewindItem } from "../../shared/rewind";

export interface InternalStagedRewind {
  conversationId: string;
  agentId: string | null;
  workspaceId: string | null;
  checkpointId: string;
  targetTurnIndex: number;
  pinId: string;
  rewoundText: string | null;
  stagedAt: string;
}

export class StagedRewindRegistry {
  private readonly entries = new Map<string, InternalStagedRewind>();
  private readonly listeners = new Set<(items: StagedRewindItem[]) => void>();

  get(conversationId: string): InternalStagedRewind | undefined {
    return this.entries.get(conversationId);
  }

  getByAgentId(agentId: string): InternalStagedRewind | undefined {
    for (const entry of this.entries.values()) {
      if (entry.agentId === agentId) return entry;
    }
    return undefined;
  }

  set(entry: InternalStagedRewind): InternalStagedRewind | undefined {
    const previous = this.entries.get(entry.conversationId);
    this.entries.set(entry.conversationId, entry);
    this.notify();
    return previous;
  }

  updateAgentContext(
    conversationId: string,
    agentId: string | null,
    workspaceId: string | null,
  ): boolean {
    const existing = this.entries.get(conversationId);
    if (!existing) return false;

    const nextAgentId = agentId ?? existing.agentId;
    const nextWorkspaceId = workspaceId ?? existing.workspaceId;
    if (nextAgentId === existing.agentId && nextWorkspaceId === existing.workspaceId) {
      return false;
    }

    this.entries.set(conversationId, {
      ...existing,
      agentId: nextAgentId,
      workspaceId: nextWorkspaceId,
    });
    this.notify();
    return true;
  }

  delete(conversationId: string): InternalStagedRewind | undefined {
    const existing = this.entries.get(conversationId);
    if (!existing) return undefined;
    this.entries.delete(conversationId);
    this.notify();
    return existing;
  }

  clearAll(): InternalStagedRewind[] {
    if (this.entries.size === 0) return [];
    const cleared = [...this.entries.values()];
    this.entries.clear();
    this.notify();
    return cleared;
  }

  listPublicItems(): StagedRewindItem[] {
    const items: StagedRewindItem[] = [];
    for (const entry of this.entries.values()) {
      if (!entry.agentId) continue;
      items.push({
        agentId: entry.agentId,
        workspaceId: entry.workspaceId,
        conversationId: entry.conversationId,
        checkpointId: entry.checkpointId,
        targetTurnIndex: entry.targetTurnIndex,
        rewoundText: entry.rewoundText,
        stagedAt: entry.stagedAt,
      });
    }
    items.sort((a, b) => a.stagedAt.localeCompare(b.stagedAt));
    return items;
  }

  protectedCheckpointIds(): Set<string> {
    const ids = new Set<string>();
    for (const entry of this.entries.values()) {
      ids.add(entry.checkpointId);
    }
    return ids;
  }

  subscribe(listener: (items: StagedRewindItem[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    if (this.listeners.size === 0) return;
    const snapshot = this.listPublicItems();
    for (const listener of [...this.listeners]) {
      try {
        listener(snapshot);
      } catch {
        // Ignore failing listener so state delivery continues for others.
      }
    }
  }
}
