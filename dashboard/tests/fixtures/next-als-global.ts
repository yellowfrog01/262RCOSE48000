// next 의 요청 저장소는 모듈을 읽는 순간 전역 AsyncLocalStorage 를 찾는다. 다른 import 보다 먼저 실린다.
import { AsyncLocalStorage } from "node:async_hooks";

(globalThis as unknown as { AsyncLocalStorage: typeof AsyncLocalStorage }).AsyncLocalStorage = AsyncLocalStorage;
