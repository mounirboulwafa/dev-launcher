/// <reference types="vite/client" />
import type { DlApi } from '../../preload/index';

declare global {
  interface Window {
    dl: DlApi;
  }
}
export {};
