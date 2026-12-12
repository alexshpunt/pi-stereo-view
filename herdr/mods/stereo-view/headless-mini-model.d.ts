export type MiniRow = {
  id: string;
  kind: string;
  text?: string;
  status?: string;
  streaming?: boolean;
};

export function recentActivity<T extends MiniRow>(rows: T[], replyLimit: number, toolLimit: number): {
  replies: T[];
  tools: T[];
};
