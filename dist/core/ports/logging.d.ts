export type Log = Pick<Console, 'info' | 'warn' | 'error'>;
export declare function errorLabel(error: unknown): string;
