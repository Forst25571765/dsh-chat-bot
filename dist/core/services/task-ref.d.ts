import type { TaskRecord } from '../ports/repositories.js';
import type { TaskRef } from '../ports/backend.js';
export declare function taskRef(task: TaskRecord): TaskRef;
export declare function taskLabel(task: TaskRecord): string;
