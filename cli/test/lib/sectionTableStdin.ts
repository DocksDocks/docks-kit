import { sectionTable } from "../../src/agentDocs/routingTable";

const raw = await Bun.stdin.text();
if (process.argv[2] === "--batch") {
  const items: ReadonlyArray<{ readonly text: string; readonly title: string }> = JSON.parse(raw);
  console.log(JSON.stringify(items.map(({ text, title }) => sectionTable(text, title))));
} else {
  const [title = ""] = process.argv.slice(2);
  console.log(JSON.stringify(sectionTable(raw, title)));
}
