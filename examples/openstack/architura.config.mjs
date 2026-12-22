// An adapter for OpenStack Nova's own log format, and an example of one: this file is all it takes to
// show a system Architura does not know. How to write your own: docs/adapter.md
//
// Nova never says which block a step belongs to, and most lines carry no duration. What it does have is
// a request id that travels from nova-api to nova-compute, and an instance id on every line about a VM.

const LINE = /^\S+ \S+ \d+ [A-Z]+ (?<module>\S+) \[(?<req>req-[\w-]+|-)[^\]]*\] (?<rest>.*)$/;
const HTTP = /^(?<ip>[\d.]+)\S* "(?<method>[A-Z]+) (?<path>\S+) HTTP\/[\d.]+" status: (?<status>\d+) .*?time: (?<s>[\d.]+)/;
const VM = /^\[instance: (?<vm>[\w-]+)\] (?<text>.*)$/;

export function adapter() {
  const vms = new Map();    // VM -> { req, creating, paused, claim } of the request that builds it
  const reasons = new Map(); // request -> why it was refused, logged one line before the answer
  let audit = null;
  const vmOf = (id) => { if (!vms.has(id)) { vms.set(id, {}); if (vms.size > 500) vms.delete(vms.keys().next().value); } return vms.get(id); };

  return ({ ts, text: line }) => {
    const m = LINE.exec(line)?.groups;
    if (!m) return null; // not Nova's format: let Architura try
    const { module, req, rest } = m;
    // a line is written when the work is over, so a step starts `ms` before it
    const step = (o) => ({ trace: req, at: ts - (o.ms ?? 0), ms: 0, line: rest, ...o });

    // -- nova-api: one line for each request it answered
    const h = HTTP.exec(rest)?.groups;
    if (h) {
      const ms = Number(h.s) * 1000;
      if (module.startsWith("nova.metadata")) // a new VM asks who it is; one address is one VM
        return step({ trace: `boot-${h.ip}`, step: `${ts}`, block: "metadata", origin: "vm", kind: "server", name: `GET ${h.path}`, ms,
          detail: h.status === "404" ? "nothing set for this VM" : "", error: Number(h.status) >= 500 ? `HTTP ${h.status}` : undefined });
      const path = h.path.replace(/\?.*/, "").replace(/^\/v2\/\w+/, "").replace(/[0-9a-f-]{36}/, ":id");
      if (path === "/servers/detail") return []; // a client polls this twice a second: understood, left out
      const error = Number(h.status) >= 400 ? reasons.get(req) ?? `HTTP ${h.status}` : undefined;
      reasons.delete(req);
      return step({ step: "api", block: "nova-api", kind: "server", ms, error, detail: `HTTP ${h.status}`,
        origin: path === "/os-server-external-events" ? "neutron" : undefined,
        name: { "POST /servers": "Create a VM", "DELETE /servers/:id": "Delete a VM", "POST /os-server-external-events": "Network is ready" }[`${h.method} ${path}`] ?? `${h.method} ${path}` });
    }
    const refused = /^HTTP exception thrown: (.*)/.exec(rest);
    if (refused) { reasons.set(req, refused[1]); return []; }

    // -- Neutron tells nova-api that the network of a VM is up; the build was waiting for that
    const plugged = /^Creating event network-vif-plugged:\S+ for instance (\S+)/.exec(rest);
    if (plugged) {
      const vm = vmOf(plugged[1]);
      return vm.req && vm.paused ? step({ trace: vm.req, step: "network", parent: "build", block: "neutron", kind: "http", name: "Wait for the network", at: vm.paused, ms: ts - vm.paused }) : [];
    }

    // -- nova-compute: the life of one VM
    const v = VM.exec(rest)?.groups;
    if (v) {
      const vm = vmOf(v.vm), t = v.text, took = Number(/^Took ([\d.]+) seconds/.exec(t)?.[1]) * 1000;
      if (t.startsWith("Attempting claim")) { Object.assign(vm, { req, claim: ts }); return []; }
      if (t === "Claim successful" && vm.claim) return step({ step: "claim", parent: "build", block: "nova-compute", kind: "job", name: "Reserve memory, disk and CPU", at: vm.claim, ms: ts - vm.claim });
      if (t === "Creating image") { vm.creating = ts; return []; }
      if (t.startsWith("VM Started") && vm.creating) return step({ trace: vm.req, step: "boot", parent: "build", block: "libvirt", kind: "job", name: "Create the disk and start the VM", at: vm.creating, ms: ts - vm.creating });
      if (t.startsWith("VM Paused")) { vm.paused = ts; return []; }
      if (t.endsWith("to build instance.")) { vms.delete(v.vm); return step({ step: "build", parent: "api", block: "nova-compute", kind: "job", name: "Build the VM", ms: took }); }
      if (t === "Terminating instance") { vm.ending = ts; return []; }
      if (t.includes("to destroy the instance")) return step({ step: "destroy", parent: "end", block: "libvirt", kind: "job", name: "Destroy the VM", ms: took });
      if (t.includes("to deallocate network")) {
        const began = vm.ending ?? ts - took;
        vms.delete(v.vm);
        return [step({ step: "release", parent: "end", block: "neutron", kind: "http", name: "Release the network", ms: took }),
          step({ step: "end", parent: "api", block: "nova-compute", kind: "job", name: "Terminate the VM", at: began, ms: ts - began })];
      }
      return []; // the other lines about a VM say nothing about time
    }

    // -- work nobody asked for
    if (rest.startsWith("Auditing locally")) { audit = ts; return []; }
    if (rest.startsWith("Compute_service record updated") && audit) return step({ trace: `audit-${audit}`, step: "audit", block: "nova-compute", origin: "timer", kind: "job", name: "Count free resources", at: audit, ms: ts - audit });
    if (/instance sync for host|synced instances from host/.test(rest)) return step({ step: "sync", block: "nova-scheduler", origin: "nova-compute", kind: "job", name: "Compare the list of VMs", detail: rest.includes("did not match") ? "did not match, made again" : "" });
    return [];
  };
}

export default {
  name: "OpenStack Nova",
  // Where a real Nova writes. `architura demo openstack` puts a replayed sample here instead.
  logs: ["nova-api", "nova-compute", "nova-scheduler"].map((as) => ({ file: `/var/log/nova/${as}.log`, as })),
  read: adapter(),
  map: { nodes: {
    user: { box: [0, 150, 180, 96], name: "Client", role: "asks for VMs" },
    "nova-api": { box: [250, 150, 180, 96], name: "Nova API", role: "takes requests" },
    "nova-compute": { box: [500, 150, 180, 96], name: "Nova Compute", role: "builds and ends VMs" },
    libvirt: { box: [750, 70, 180, 96], name: "Hypervisor", role: "libvirt" },
    neutron: { box: [500, 300, 180, 96], name: "Neutron", role: "network" },
    "nova-scheduler": { box: [750, 230, 180, 96], name: "Scheduler", role: "knows every host" },
    vm: { box: [0, 300, 180, 96], name: "New VM", role: "starting up" },
    metadata: { box: [250, 300, 180, 96], name: "Metadata API", role: "tells a VM who it is" },
    timer: { box: [500, 0, 180, 96], name: "Timer", role: "every minute" },
  } },
  // a VM takes seconds, not milliseconds; these limits are ours, by kind of step
  targets: { request: { good: 25_000, bad: 60_000 }, job: { good: 10_000, bad: 60_000 }, http: { good: 5_000, bad: 30_000 } },
};
