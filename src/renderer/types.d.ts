import type { TytApi } from '../main/preload';
declare global { interface Window { tyt: TytApi; __tyt?: unknown } }
