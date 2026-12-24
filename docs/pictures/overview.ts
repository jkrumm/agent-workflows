/** The path of one agw call through the platform: the picture in the README, drawn by `basalt-ui diagram`. */
import type { DiagramStory } from 'basalt-ui/static'

export const overview: DiagramStory = {
  id: 'overview',
  title: 'How one agw call runs',
  height: 400,
  nodes: {
    caller: { label: 'Caller', sub: 'Claude Code, chat, cron', tone: 'accent' },
    agw: { label: 'agw', sub: 'one generated CLI' },
    host: { label: 'Host', sub: 'middleware: journal, cost, telemetry', tone: 'zone' },
    workflow: { label: 'Workflow', sub: 'typed steps' },
    journal: { label: 'Journal', sub: 'one row per step' },
    gateway: { label: 'Gateway', sub: 'holds the provider keys' },
    providers: { label: 'Model providers', sub: 'Claude, OpenAI, others' },
  },
  scenes: [
    {
      title: 'One call',
      text: 'A caller starts a workflow through agw. The host runs it inside the middleware, which journals every step. Each model call leaves through the gateway, the only place that holds the provider keys.',
      at: {
        caller: [14, 20, 170, 56],
        agw: [230, 20, 140, 56],
        host: [14, 110, 452, 170],
        workflow: [230, 172, 170, 58],
        journal: [28, 172, 140, 58],
        gateway: [230, 320, 170, 58],
        providers: [28, 320, 164, 58],
      },
      edges: ['caller>agw', 'agw>workflow', 'workflow>journal', 'workflow>gateway', 'gateway>providers'],
    },
  ],
}
