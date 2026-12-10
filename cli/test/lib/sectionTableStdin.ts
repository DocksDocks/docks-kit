import { sectionTable } from "../../src/agentDocs/routingTable";

const [title = ""] = process.argv.slice(2);
console.log(JSON.stringify(sectionTable(await Bun.stdin.text(), title)));
