import type { NavigationKind, Position, Target } from './types';
import type { SemanticSpan } from './semantic';

export interface NavigationServer {
  readonly healthy: boolean;
  /** True once the project analysis is done, so a quick query is answered without waiting. */
  readonly analysisReady: boolean;
  sync(uri: string, text: string): Promise<void>;
  navigate(uri: string, text: string, position: Position, kind: NavigationKind, signal?: AbortSignal): Promise<Target[]>;
  virtualText(uri: string, signal?: AbortSignal): Promise<string>;
  close(uri: string): Promise<void>;
  semanticTokens?(uri: string, text: string, signal?: AbortSignal): Promise<SemanticSpan[]>;
  dispose(): void;
}
