import test from "node:test";
import assert from "node:assert/strict";
import { resourcesInCommand } from "../skills/roster/scripts/src/resources.mjs";

const check = (cases) => {
  for (const [command, ...hosts] of cases)
    assert.deepEqual(resourcesInCommand(command), hosts.map((h) => "pod:" + h), command);
};

test("ssh options never stand in for the host", () => {
  check([
    ["ssh -o BatchMode=yes -o ConnectTimeout=5 h1 nvidia-smi", "h1"],
    ["ssh -oBatchMode=yes u@h1", "h1"],
    ["ssh -o 'ProxyCommand ssh -W %h:%p jump' h1 ls", "h1"],
    ["ssh -vp 22 h1", "h1"],
    ["ssh -fNL 8080:localhost:80 h1", "h1"],
    ["ssh -p22 -Jjump ssh://u@h1:2222/", "h1"],
    ["ssh \\\n  -p 22 \\\n  h1 ls", "h1"],
    ["ssh h1>out 2>&1", "h1"],
    ["ssh -Q cipher"],
    ["gcloud compute ssh --zone us-c1-a --project p u@h1 -- -L 1:localhost:1", "h1"],
    ["autossh -M 0 -N -L 1:localhost:1 h1", "h1"],
    ["mosh --ssh='ssh -p 22' u@h1", "h1"],
  ]);
});

test("copies name their remote host and leave local paths alone", () => {
  check([
    ["scp -P 22 -r u@h1:/a ./b", "h1"],
    ["scp h1:/a h2:/b", "h1", "h2"],
    ["scp /a/b:c ./d:e /tmp"],
    ["sftp -P 22 u@h1:/a", "h1"],
    ["rsync -av -e 'ssh -o BatchMode=yes -i k' u@h1:/a b", "h1"],
    ["rsync --rsh=ssh --exclude 'x:y' a h1:b", "h1"],
    ["rsync -av rsync://h1/mod x", "h1"],
    ["rsync -av a/ b/"],
    ["gcloud compute scp f h1:/tmp --zone z", "h1"],
  ]);
});

test("hosts are found behind wrappers, substitutions and nested shells", () => {
  check([
    ["FOO=1 sudo -u bob timeout -k 5 30 /usr/bin/ssh h1 ls", "h1"],
    ["sshpass -p x ssh h1", "h1"],
    ["cd x && (ssh h1 ls) | tee log; if ssh h2 true; then :; fi", "h1", "h2"],
    ['echo "$(ssh h1 hostname)" `ssh h2 hostname`', "h1", "h2"],
    ["ssh -p $((20 + 2)) h1", "h1"],
    ["bash -lc \"ssh h1 'ssh h2 ls'\"", "h1", "h2"],
    ["bash <<'EOF'\nssh h1 ls\nEOF\nssh h2", "h1", "h2"],
    [["bash", "-lc", "ssh h1 ls"], "h1"],
  ]);
  assert.deepEqual(resourcesInCommand("ssh h1 <<'EOF'\ntmux new -d -s train\nEOF\ntmux new -s local"), [
    "pod:h1",
    "job:h1:train",
  ]);
});

test("text that only mentions ssh is not a host", () => {
  check([
    ["git commit -m 'fix ssh handling'"],
    ['git commit -m "use ssh to connect"'],
    ["grep -rn ssh README.md"],
    ["cat ~/.ssh config"],
    ["sudo apt install ssh curl"],
    ["cat > notes.md <<'EOF'\nThen ssh into the pod\nEOF"],
    ["cat > notes.md <<-EOF\n\tssh box\n\tEOF"],
    ["ls # then ssh box"],
    ["python3 -c \"print('ssh foo')\""],
    ['for h in a b; do ssh "$h" ls; done'],
  ]);
});
