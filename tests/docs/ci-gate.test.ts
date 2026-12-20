import { readFileSync } from "node:fs";

import { expect, test } from "vitest";

function textOf(path: string): string {
  return readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
}

// T1: the URL of the gate is a secret as the token is, because whoever has it can send tokens of
// the right form, and each such call costs a read of app storage. The id of an assessment is no
// secret. The example holds no token.
test("the example workflow takes the URL and the token from secrets, and the id of the assessment from variables", () => {
  const workflow = textOf("examples/github-actions/contextguard-gate.yml");

  expect(workflow.match(/\$\{\{ *(?:secrets|vars)\.[A-Za-z_]+ *\}\}/g)).toEqual([
    "${{ secrets.CONTEXTGUARD_GATE_URL }}",
    "${{ vars.CONTEXTGUARD_ASSESSMENT_ID }}",
    "${{ secrets.CONTEXTGUARD_TOKEN }}",
  ]);
  expect(workflow).not.toContain("cg1_");
});

// T1 for artifact submissions: the workflow that sends an artifact keeps the same secrets, and the name of the
// artifact and the path of its file are no secrets. It sends one artifact (K8) with a POST, and
// the answer to it is its result, with the exits of the workflow for GET: a GET after it would
// answer for whatever another pipeline or a revalidation in the app stored in between.
test("the example workflow of stage B takes the URL and the token from secrets, posts one artifact, and ends with the answer to it", () => {
  const workflow = textOf("examples/github-actions/contextguard-gate-with-artifact.yml");
  const gate = textOf("examples/github-actions/contextguard-gate.yml");
  const lastLines = (text: string): string[] => text.trimEnd().split(/\r?\n/).slice(-2);

  expect([...new Set(workflow.match(/\$\{\{ *(?:secrets|vars)\.[A-Za-z_]+ *\}\}/g))]).toEqual([
    "${{ secrets.CONTEXTGUARD_GATE_URL }}",
    "${{ vars.CONTEXTGUARD_ASSESSMENT_ID }}",
    "${{ vars.CONTEXTGUARD_ARTIFACT_NAME }}",
    "${{ vars.CONTEXTGUARD_ARTIFACT_FILE }}",
    "${{ secrets.CONTEXTGUARD_TOKEN }}",
  ]);
  expect(workflow).not.toContain("cg1_");
  expect(workflow).toContain("artifacts: [{name: $name, resource: $artifact[0]}]");
  expect(workflow).toContain("-X POST");
  expect(workflow).not.toContain("Ask ContextGuard");
  expect(lastLines(workflow)).toEqual(lastLines(gate));
  expect(lastLines(gate)).toEqual([`          [ "$answer" = '{"gate":"pass"}' ] && exit 0`, "          exit 1"]);
});

// The run of a step that calls the gate, line by line.
function stepsThatCallTheGate(workflow: string): string[][] {
  return workflow
    .split("      - ")
    .filter((step) => step.includes("curl "))
    .map((step) => step.split(/\r?\n/).map((line) => line.trim()));
}

// --slurpfile reads every JSON value of the file into an array (jq manual). The body is built only
// from a file of exactly one value: a build that wrote two would have the first sent and the second
// never checked. jq -e exits with 4 when select gives no value, as for an empty file or one of
// several values, and the step ends with exit 2 before the POST, with a text that holds nothing of
// the file.
test("the workflow of stage B builds the body only from an artifact file of exactly one JSON value, and ends with exit 2 before the POST otherwise", () => {
  const [lines = []] = stepsThatCallTheGate(textOf("examples/github-actions/contextguard-gate-with-artifact.yml"));
  const body = lines.findIndex((line) => line.endsWith("> body.json || { echo \"ContextGuard could not check the artifact.\"; exit 2; }"));
  const post = lines.findIndex((line) => line.includes("curl ") && line.includes("-X POST"));

  expect(lines[body]).toBe(
    `jq -en --arg id "$ASSESSMENT_ID" --arg name "$ARTIFACT_NAME" --slurpfile artifact "$ARTIFACT_FILE" 'select(($artifact | length) == 1) | {assessmentId: $id, artifacts: [{name: $name, resource: $artifact[0]}]}' > body.json || { echo "ContextGuard could not check the artifact."; exit 2; }`,
  );
  expect(post).toBeGreaterThan(body);
});

// A step checks the status before anything reads or prints the answer: a status that is not 200
// may come from Forge or a proxy before the handler, with a body that ContextGuard never wrote. It
// prints an answer of 200 only after jq has found it to be one of the answers of the gate, and
// otherwise a text of its own. curl -s, without -S: an error of curl can name the host of the URL,
// which is a secret.
test.each(["contextguard-gate.yml", "contextguard-gate-with-artifact.yml"])("each step of %s that calls the gate checks the status before it reads or prints the answer, and prints only an answer that it has checked", (name) => {
  const steps = stepsThatCallTheGate(textOf(`examples/github-actions/${name}`));

  expect(steps).toHaveLength(1);
  for (const lines of steps) {
    const call = lines.findIndex((line) => line.includes("curl "));
    const statusCheck = lines.findIndex((line) => line.startsWith('[ "$status" = "200" ] ||'));
    expect(lines[call]).toMatch(/curl -s -o answer\.json /);
    expect(statusCheck).toBe(call + 1);
    const usesOfTheAnswer = lines.flatMap((line, index) => (line.includes("answer.json") && index !== call ? [index] : []));
    expect(usesOfTheAnswer.length).toBeGreaterThan(0);
    expect(usesOfTheAnswer.every((index) => index > statusCheck)).toBe(true);
    expect(lines.filter((line) => /\bcat\b/.test(line))).toEqual([]);
    const prints = lines.filter((line) => /\becho\b/.test(line));
    expect(prints.filter((line) => !line.includes('echo "$answer"') && /echo "[^"]*\$(?!status\b)/.test(line))).toEqual([]);
    const shown = lines.findIndex((line) => line === 'echo "$answer"');
    expect(shown).toBeGreaterThan(statusCheck);
    expect(lines[shown - 1]).toMatch(/^\[ -n "\$answer" \] \|\| \{ echo "ContextGuard could not [a-z ]+\."; exit 2; \}$/);
    expect(lines.find((line) => line.startsWith("answer=$(jq -cs "))).toContain('select(. == {gate: "pass"} or ');
  }
});

// What a pipeline gets back. The README states each answer that is not a failing
// gate with its status and its body as the manifest has them, so that a pipeline can be written
// from the README alone.
test("the README states every answer of the gate with its status and its body as the manifest has them", () => {
  const answers = [...textOf("manifest.yml").matchAll(/statusCode: (\d+)\r?\n\s+contentType: application\/json\r?\n\s+body: '([^']*)'/g)].map((match) => ({
    statusCode: match[1],
    body: match[2],
  }));
  const readme = textOf("README.md");

  expect(answers).toHaveLength(18);
  const stated = answers.filter(({ body }) => !body.startsWith('{"gate":"fail"'));
  expect(stated).toHaveLength(11);
  for (const { statusCode, body } of stated) {
    expect(readme).toContain(`| ${statusCode} | \`${body}\` |`);
  }
});

// What the table does not hold: an answer that does not come from the handler of the gate.
test("the README says that the table holds the answers of the handler only, and what the workflows do with another answer", () => {
  const readme = textOf("README.md");

  expect(readme).toContain("The table holds the answers of the handler of the gate only.");
  expect(readme).toContain('the example workflows print only "ContextGuard could not evaluate the gate (HTTP <status>)."');
  expect(readme).not.toContain("Forge sends only the answers of this table");
});

// One pipeline sends one artifact to one assessment, and the answer to its POST is its result. A
// gate over the artifacts of one build would need the answers bound to the revisions that the build
// sent, which nothing does, so it is a limit and not a step to repeat.
test("the README makes the answer to the POST the result of the build, and a gate over several artifacts of one build a limit", () => {
  const readme = textOf("README.md");
  const workflow = textOf("examples/github-actions/contextguard-gate-with-artifact.yml");

  expect(readme).not.toContain("To send several artifacts, send one POST for each, then ask the gate.");
  expect(workflow).not.toContain("For more artifacts, repeat");
  expect(readme).toContain("- One pipeline sends one artifact to one assessment. A gate over several artifacts of one build is not supported:");
  expect(readme).toContain("The workflow that sends an artifact ends with the answer to its POST, and does not ask the gate again:");
  expect(readme).toContain("The workflow that only asks the gate answers for the assessment as it is stored when it asks, whoever wrote it last");
});

// What was deployed and run is stated as reported: which deployed
// development version has the POST, that the commits after it are in no deployed version, that no
// version with the gate is installed, and that the jq filter of the workflows was run once, off a
// site.
test("the README and DECISIONS state the deployment of the gate and the run of the jq filter as they were reported", () => {
  const readme = textOf("README.md");
  const decisions = textOf("docs/DECISIONS.md");

  expect(readme).not.toContain("sending an artifact with a POST is in no deployed version");
  expect(readme).not.toContain("The commits after `4ac8385` add the POST of an artifact, which no deployed version has.");
  expect(readme).toContain("Development version 5.9.0, deployed from commit `deff04f`, has the gate with the POST of an artifact. Forge made it a minor version, asked for no approval, and reported it as eligible for the Runs on Atlassian program.");
  expect(readme).toContain("The commits after `deff04f`, among them the changes of the token and of the screens, are in no deployed version.");
  expect(readme).toContain("No version with the gate is installed on a site, and the gate has not been tested on a site.");
  expect(readme).toContain("production version 3.1.0 does not have it");
  expect(readme).toContain("On 20 December the coordinator ran the jq filters of the example workflows three times, with `bash -e`, the real `jq` and a stand-in for `curl`.");
  expect(readme).toContain("At commit `f4ebb2d`, at about 23:55 WIB, with the workflow that sends an artifact as blob `4a81f46`:");
  expect(readme).not.toContain("that change has not been run yet");
  expect(decisions).toContain("di `f4ebb2d` (blob workflow `4a81f46`), sekitar pukul 23.55 WIB");
  expect(decisions).not.toContain("Workflow artifact sesudah B5 belum dijalankan");
  expect(decisions).not.toContain("workflow sesudah B5 belum diuji dengan `jq`");
  expect(readme).toContain("At commit `f7c8f05`, on both workflows as they were then:");
  expect(readme).toContain("At commit `b5e7035`, on both workflows as they are now, 14 cases each:");
  expect(readme).not.toContain("Which commit of the workflow was run is not recorded.");
  expect(decisions).toContain("di `b5e7035`, kedua workflow sekarang, 14 kasus masing-masing");
  expect(decisions).not.toContain("Filter `jq` belum pernah dijalankan");
  expect(decisions).not.toContain("filter `jq`-nya belum pernah dijalankan");
});

// The size of the body is checked before JSON.parse, and the complexity of the JSON
// after it, since assertJsonComplexity takes the value that JSON.parse gives.
test("the spec gives the checks of the body of a POST in the order in which the gate runs them", () => {
  const spec = textOf("docs/spec/pipeline.md");

  expect(spec).not.toContain("kompleksitas JSON diperiksa sebelum parse");
  expect(spec).not.toContain("body paling besar 400.000 byte");
  expect(spec).toContain("body paling besar 110.000 byte, dicek sebelum parse");
  expect(spec).toContain("lalu kompleksitas JSON diperiksa sesudah parse");
});

// The answer holds for one moment as far as the gate checks it, a 409 is
// promised only for a change stored before those checks, a GET can be answered with 409 too, an
// old screen can no longer revalidate, and the examples that hold are the files of the workflows.
test("the README and the spec state the one moment and the 409 as the gate checks them, and point to the example workflows", () => {
  const readme = textOf("README.md");
  const spec = textOf("docs/spec/pipeline.md");

  expect(readme).toContain(
    "after its reads, the gate reads again each key that it found empty of the assessment, of the evidence logs of its artifacts and of the evidence records that those logs list, and answers only when each is still empty and the project was not reset meanwhile. This holds up to those checks at the end of the call: a change that is stored after them is not in the answer, and the next call judges it.",
  );
  expect(readme).toContain("a GET during which the project was reset is answered with 409 at once");
  expect(readme).toContain("A call whose artifact was replaced before the checks at the end of the call is answered with 409; a replacement after them is judged by the next call.");
  expect(spec).not.toContain("Tahap B menunggu balasan koordinator");
  expect(spec).not.toContain("panggilan CI berikutnya mengirim artifact lagi");
  expect(spec).not.toContain("hanya terjadi di jalur tulis");
  expect(spec).not.toContain("name: Ask ContextGuard");
  expect(spec).toContain("Revalidasi dari layar yang dibuka sebelum POST CI ditolak sebelum tulisan pertama");
  expect(spec).toContain("- `examples/github-actions/contextguard-gate-with-artifact.yml`: Tahap B, satu POST satu artifact");
});

// The reads of a GET hold right after an import, and grow with each check (tests/ci/reads-of-a-gate.test.ts).
// A call can read a key more than once, so the README counts get operations, as Forge counts them,
// and not keys.
test("the README gives the get operations of a GET right after an import, and after a check of the demo", () => {
  const readme = textOf("README.md");

  expect(readme).not.toMatch(/reads \d+ keys/);
  expect(readme).toContain("One GET that evaluates an assessment right after its import makes 26 get operations on app storage for the demo, 70 in 74 requests of 10 KB for the sample, and 146 for the largest bundle that an import takes.");
  expect(readme).toContain('for the demo, a GET makes 28 get operations after the fix of release-order, and 28 after "Run check" of it');
});

// The get and set operations of a POST depend on what was stored before it, so each number names
// the state that it begins from, and the order of builds of the demo has numbers of its own
// (tests/ci/reads-of-a-post.test.ts).
test("the README gives the get and set operations of a POST with the state that each begins from, and those of the two builds of the demo", () => {
  const readme = textOf("README.md");

  expect(readme).toContain("Right after the import of the demo, a POST of the fixed artifact of release-order makes 44 get and 10 set operations.");
  expect(readme).toContain("In the order of builds of the demo, from right after the import:");
});
