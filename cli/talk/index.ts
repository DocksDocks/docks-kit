// Entry of the talk extension bundle; `cli/scripts/build-talk.ts` builds it
// into `talk.js`. omp loads its default export, the extension factory
// (plan #250); the transport API of plan #249 stays exported for the tests.
export { default } from "./extension";
export { type Target } from "./transport/request";
export { TalkTransport } from "./transport/transport";
