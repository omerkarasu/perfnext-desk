import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound, Link2, MoreHorizontal, Plus, Power, RefreshCw, Server, Trash2 } from "lucide-react";
import { useState } from "react";
import { ListRow, NoAccess, Section, SettingsPage } from "@/components/layout";
import { StatePill, SummaryStrip } from "@/components/settings2/bits";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog } from "@/components/ui/dialog";
import { Field, TextInput } from "@/components/ui/input";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { Select } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { toast } from "@/components/ui/toast";
import { errorMessage } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import type { StalwartConnectMode, StalwartMailbox } from "@/lib/api/types";
import { q, qk } from "@/lib/queries";
import { atLeast, useRole, useSession } from "@/lib/session";

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${i === 0 ? v : v.toFixed(1)} ${units[i]}`;
}

export default function MailServer() {
  const role = useRole();
  const me = useSession((s) => s.user);
  const qc = useQueryClient();
  const enabledAdmin = atLeast(role, "admin");

  const statusQuery = useQuery({ ...q.stalwartStatus(), enabled: enabledAdmin });
  const listQuery = useQuery({ ...q.stalwartMailboxes(), enabled: enabledAdmin });
  const membersQuery = useQuery({ ...q.members(), enabled: enabledAdmin });

  const [createOpen, setCreateOpen] = useState(false);
  const [passwordTarget, setPasswordTarget] = useState<StalwartMailbox | null>(null);
  const [connectTarget, setConnectTarget] = useState<StalwartMailbox | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<StalwartMailbox | null>(null);

  const invalidateAll = () => {
    void qc.invalidateQueries({ queryKey: qk.stalwartMailboxes });
    void qc.invalidateQueries({ queryKey: qk.mailboxes });
    void qc.invalidateQueries({ queryKey: qk.mailAccounts });
    void qc.invalidateQueries({ queryKey: qk.mailAccountsManage });
    void qc.invalidateQueries({ queryKey: qk.members });
  };

  const toggleMutation = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) => api.stalwart.mailboxes.update(id, { enabled }),
    onSuccess: (updated) => {
      toast.success(updated.enabled ? `${updated.email} enabled.` : `${updated.email} disabled.`);
      invalidateAll();
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  if (!enabledAdmin) {
    return (
      <SettingsPage title="Mail server">
        <NoAccess what="mail server mailboxes" />
      </SettingsPage>
    );
  }

  const status = statusQuery.data;
  const mailboxes = listQuery.data ?? [];
  const members = membersQuery.data ?? [];
  const activeCount = mailboxes.filter((m) => m.enabled).length;
  const disabledCount = mailboxes.filter((m) => !m.enabled).length;
  const linkedCount = mailboxes.filter((m) => m.collab_account_id || m.support_mailbox_id).length;

  return (
    <SettingsPage
      title="Mail server"
      description="Create, suspend, reset passwords, and connect @perfnext.com mailboxes directly in Stalwart without manual IMAP setup."
      actions={
        status?.enabled ? (
          <div className="flex items-center gap-2">
            <Button variant="ghost" icon={<RefreshCw />} onClick={() => invalidateAll()}>
              Refresh
            </Button>
            <Button variant="primary" icon={<Plus />} onClick={() => setCreateOpen(true)}>
              New mailbox
            </Button>
          </div>
        ) : undefined
      }
    >
      {statusQuery.isLoading ? (
        <Section flush>
          <div className="p-4">
            <Skeleton className="h-5 w-64" />
          </div>
        </Section>
      ) : !status?.enabled ? (
        <Section title="Not configured">
          <p className="py-3 text-xs text-fg-3">
            Set STALWART_URL, STALWART_ADMIN_USER, STALWART_ADMIN_PASSWORD, STALWART_DOMAIN, STALWART_DOMAIN_ID, and STALWART_MAIL_HOST to manage mailboxes here.
          </p>
        </Section>
      ) : (
        <>
          <Section
            title="Stalwart connection"
            description={`Managing @${status.domain} over JMAP with TLS IMAP (${status.mail_host}:${status.imap_port}) and SMTP (${status.mail_host}:${status.smtp_port}).`}
          >
            <div className="flex flex-wrap items-center justify-between gap-3 py-3">
              <div className="flex items-center gap-2.5">
                <span className="flex size-8 items-center justify-center rounded-md bg-sunken text-fg-2">
                  <Server className="size-4" />
                </span>
                <div>
                  <div className="text-[13px] font-medium text-fg">{status.mail_host}</div>
                  <div className="mono text-[11.5px] text-fg-3">Domain: {status.domain} · Account password changes automatically sync to Stalwart</div>
                </div>
              </div>
              <Badge tone="ok">Connected</Badge>
            </div>
          </Section>

          <SummaryStrip
            items={[
              { label: "Total", value: mailboxes.length },
              { label: "Active", value: activeCount, tone: "green" },
              { label: "Disabled", value: disabledCount, tone: disabledCount ? "amber" : undefined },
              { label: "Connected in Desk", value: linkedCount },
            ]}
          />

          <Section flush title={`Mailboxes (${mailboxes.length})`}>
            {listQuery.isLoading ? (
              <div className="flex flex-col gap-2 p-4">
                <Skeleton className="h-10 w-full" />
                <Skeleton className="h-10 w-full" />
              </div>
            ) : listQuery.isError ? (
              <div className="p-4 text-xs text-danger-fg">{errorMessage(listQuery.error)}</div>
            ) : mailboxes.length === 0 ? (
              <div className="p-6 text-center text-xs text-fg-3">No mailboxes found in Stalwart for @{status.domain}.</div>
            ) : (
              <div>
                {mailboxes.map((m) => (
                  <ListRow key={m.id}>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="mono text-[13px] font-medium text-fg">{m.email}</span>
                        {m.display_name && m.display_name !== m.email && (
                          <span className="truncate text-xs text-fg-3">{m.display_name}</span>
                        )}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-fg-3">
                        <StatePill state={m.enabled ? "active" : "paused"}>
                          {m.enabled ? "Active" : "Disabled"}
                        </StatePill>
                        {m.desk_user_id && (
                          <Badge tone="neutral">
                            Desk user ({m.desk_role || "member"})
                          </Badge>
                        )}
                        {m.collab_account_id && (
                          <Badge tone={m.collab_status === "error" ? "warn" : "ok"}>
                            Private inbox ({m.collab_status})
                          </Badge>
                        )}
                        {m.support_mailbox_id && (
                          <Badge tone={m.support_status === "active" ? "ok" : "neutral"}>
                            Support queue ({m.support_status})
                          </Badge>
                        )}
                        {!m.collab_account_id && !m.support_mailbox_id && (
                          <Badge tone="outline">System / external</Badge>
                        )}
                        <span className="mono text-fg-4">{formatBytes(m.used_disk_bytes)}</span>
                      </div>
                    </div>

                    <Menu>
                      <MenuTrigger asChild>
                        <Button size="sm" variant="ghost" square aria-label={`Actions for ${m.email}`}>
                          <MoreHorizontal className="size-4" />
                        </Button>
                      </MenuTrigger>
                      <MenuContent>
                        <MenuItem
                          icon={<Power />}
                          onSelect={() => toggleMutation.mutate({ id: m.id, enabled: !m.enabled })}
                        >
                          {m.enabled ? "Disable mailbox" : "Enable mailbox"}
                        </MenuItem>
                        <MenuItem icon={<KeyRound />} onSelect={() => setPasswordTarget(m)}>
                          Change password
                        </MenuItem>
                        <MenuItem icon={<Link2 />} onSelect={() => setConnectTarget(m)}>
                          Desk inbox link
                        </MenuItem>
                        {me?.email?.toLowerCase() !== m.email.toLowerCase() && (
                          <>
                            <MenuSeparator />
                            <MenuItem danger icon={<Trash2 />} onSelect={() => setDeleteTarget(m)}>
                              Delete mailbox
                            </MenuItem>
                          </>
                        )}
                      </MenuContent>
                    </Menu>
                  </ListRow>
                ))}
              </div>
            )}
          </Section>
        </>
      )}

      {createOpen && status?.domain && (
        <CreateMailboxDialog
          domain={status.domain}
          members={members}
          onClose={() => setCreateOpen(false)}
          onSaved={() => {
            setCreateOpen(false);
            invalidateAll();
          }}
        />
      )}

      {passwordTarget && (
        <PasswordDialog
          mailbox={passwordTarget}
          onClose={() => setPasswordTarget(null)}
          onSaved={() => {
            setPasswordTarget(null);
            invalidateAll();
          }}
        />
      )}

      {connectTarget && (
        <ConnectDialog
          mailbox={connectTarget}
          members={members}
          onClose={() => setConnectTarget(null)}
          onSaved={() => {
            setConnectTarget(null);
            invalidateAll();
          }}
        />
      )}

      {deleteTarget && (
        <DeleteDialog
          mailbox={deleteTarget}
          onClose={() => setDeleteTarget(null)}
          onDeleted={() => {
            setDeleteTarget(null);
            invalidateAll();
          }}
        />
      )}
    </SettingsPage>
  );
}

type MemberItem = { user: { id: string; name: string; email: string }; role: string };

function CreateMailboxDialog({
  domain,
  members,
  onClose,
  onSaved,
}: {
  domain: string;
  members: MemberItem[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [localPart, setLocalPart] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [createDeskUser, setCreateDeskUser] = useState(true);
  const [deskRole, setDeskRole] = useState<"admin" | "agent" | "viewer">("agent");
  const [connectMode, setConnectMode] = useState<StalwartConnectMode>("private_collab");
  const [ownerUserId, setOwnerUserId] = useState<string>("auto");

  const mut = useMutation({
    mutationFn: () =>
      api.stalwart.mailboxes.create({
        local_part: localPart.trim().toLowerCase(),
        display_name: displayName.trim() || undefined,
        password,
        create_desk_user: createDeskUser,
        desk_role: deskRole,
        connect_mode: connectMode,
        owner_user_id: ownerUserId !== "auto" ? ownerUserId : undefined,
      }),
    onSuccess: (created) => {
      toast.success(`${created.email} created in Stalwart.`);
      onSaved();
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title="New mailbox"
      description={`Create an @${domain} mailbox in Stalwart and optionally link it to PerfNext Desk.`}
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose} disabled={mut.isPending}>
            Cancel
          </Button>
          <Button
            variant="primary"
            loading={mut.isPending}
            disabled={!localPart.trim() || password.length < 12}
            onClick={() => mut.mutate()}
          >
            Create mailbox
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-3.5 py-2">
        <Field label="Address" hint={`Full address will be ${localPart.trim().toLowerCase() || "name"}@${domain}`}>
          {(f) => (
            <TextInput
              {...f}
              autoFocus
              className="mono"
              value={localPart}
              placeholder="e.g. support or alice"
              onChange={(e) => setLocalPart(e.target.value)}
            />
          )}
        </Field>
        <Field label="Display name" optional>
          {(f) => (
            <TextInput
              {...f}
              value={displayName}
              placeholder="e.g. PerfNext Support"
              onChange={(e) => setDisplayName(e.target.value)}
            />
          )}
        </Field>
        <Field label="Password" hint="Minimum 12 characters. Used for both Stalwart mail and Desk login if enabled.">
          {(f) => (
            <TextInput
              {...f}
              type="password"
              autoComplete="new-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          )}
        </Field>

        <label className="flex items-center gap-2 text-[12.5px] text-fg">
          <Checkbox checked={createDeskUser} onCheckedChange={setCreateDeskUser} />
          <span>Create or sync PerfNext Desk user with the same password</span>
        </label>

        {createDeskUser && (
          <Field label="PerfNext Desk role">
            {(f) => (
              <Select
                id={f.id}
                value={deskRole}
                onChange={(v) => setDeskRole(v)}
                options={[
                  { value: "agent", label: "Agent" },
                  { value: "admin", label: "Admin" },
                  { value: "viewer", label: "Viewer" },
                ]}
              />
            )}
          </Field>
        )}

        <Field label="Desk inbox connection">
          {(f) => (
            <Select
              id={f.id}
              value={connectMode}
              onChange={(v) => setConnectMode(v)}
              options={[
                { value: "private_collab", label: "Private inbox (Collab)" },
                { value: "support_mailbox", label: "Support queue (Tickets)" },
                { value: "none", label: "System only (no inbox sync)" },
              ]}
            />
          )}
        </Field>

        {connectMode === "private_collab" && !createDeskUser && members.length > 0 && (
          <Field label="Private inbox owner">
            {(f) => (
              <Select
                id={f.id}
                value={ownerUserId}
                onChange={setOwnerUserId}
                options={[
                  { value: "auto", label: "Match by address (or me)" },
                  ...members.map((m) => ({ value: m.user.id, label: `${m.user.name} (${m.user.email})` })),
                ]}
              />
            )}
          </Field>
        )}
      </div>
    </Dialog>
  );
}

function PasswordDialog({
  mailbox,
  onClose,
  onSaved,
}: {
  mailbox: StalwartMailbox;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [password, setPassword] = useState("");
  const [syncDesk, setSyncDesk] = useState(true);

  const mut = useMutation({
    mutationFn: () =>
      api.stalwart.mailboxes.update(mailbox.id, {
        password,
        sync_desk_password: syncDesk,
      }),
    onSuccess: () => {
      toast.success(`Password updated for ${mailbox.email}.`);
      onSaved();
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Change password · ${mailbox.email}`}
      description="Updates the password in Stalwart and any connected Desk inbox credentials."
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose} disabled={mut.isPending}>
            Cancel
          </Button>
          <Button
            variant="primary"
            loading={mut.isPending}
            disabled={password.length < 12}
            onClick={() => mut.mutate()}
          >
            Update password
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-3.5 py-2">
        <Field label="New password" hint="Minimum 12 characters.">
          {(f) => (
            <TextInput
              {...f}
              autoFocus
              type="password"
              autoComplete="new-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          )}
        </Field>
        {mailbox.desk_user_id && (
          <label className="flex items-center gap-2 text-[12.5px] text-fg">
            <Checkbox checked={syncDesk} onCheckedChange={setSyncDesk} />
            <span>Also update PerfNext Desk login password for {mailbox.email}</span>
          </label>
        )}
      </div>
    </Dialog>
  );
}

function ConnectDialog({
  mailbox,
  members,
  onClose,
  onSaved,
}: {
  mailbox: StalwartMailbox;
  members: MemberItem[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const initialMode: StalwartConnectMode = mailbox.support_mailbox_id
    ? "support_mailbox"
    : mailbox.collab_account_id
      ? "private_collab"
      : "none";
  const [mode, setMode] = useState<StalwartConnectMode>(initialMode);
  const [ownerUserId, setOwnerUserId] = useState<string>(mailbox.collab_owner_id ?? mailbox.desk_user_id ?? "auto");
  const [password, setPassword] = useState("");

  const mut = useMutation({
    mutationFn: () =>
      api.stalwart.mailboxes.update(mailbox.id, {
        connect_mode: mode,
        owner_user_id: mode === "private_collab" && ownerUserId !== "auto" ? ownerUserId : undefined,
        password: mode !== "none" && password ? password : undefined,
      }),
    onSuccess: () => {
      toast.success(`Inbox link updated for ${mailbox.email}.`);
      onSaved();
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const needsPassword = mode !== "none";

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Desk inbox link · ${mailbox.email}`}
      description="Connect this Stalwart mailbox as a member's private inbox or a workspace support queue."
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose} disabled={mut.isPending}>
            Cancel
          </Button>
          <Button
            variant="primary"
            loading={mut.isPending}
            disabled={needsPassword && password.length < 12}
            onClick={() => mut.mutate()}
          >
            Save connection
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-3.5 py-2">
        <Field label="Connection mode">
          {(f) => (
            <Select
              id={f.id}
              value={mode}
              onChange={(v) => setMode(v)}
              options={[
                { value: "private_collab", label: "Private inbox (Collab)" },
                { value: "support_mailbox", label: "Support queue (Tickets)" },
                { value: "none", label: "Unlinked / system only" },
              ]}
            />
          )}
        </Field>
        {mode === "private_collab" && members.length > 0 && (
          <Field label="Owner">
            {(f) => (
              <Select
                id={f.id}
                value={ownerUserId}
                onChange={setOwnerUserId}
                options={[
                  { value: "auto", label: "Default owner" },
                  ...members.map((m) => ({ value: m.user.id, label: `${m.user.name} (${m.user.email})` })),
                ]}
              />
            )}
          </Field>
        )}
        {needsPassword && (
          <Field label="Mailbox password" hint="Required to seal credentials for IMAP/SMTP sync (or set a new unified password).">
            {(f) => (
              <TextInput
                {...f}
                type="password"
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            )}
          </Field>
        )}
      </div>
    </Dialog>
  );
}

function DeleteDialog({
  mailbox,
  onClose,
  onDeleted,
}: {
  mailbox: StalwartMailbox;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const [disconnect, setDisconnect] = useState(true);

  const mut = useMutation({
    mutationFn: () => api.stalwart.mailboxes.remove(mailbox.id, disconnect),
    onSuccess: () => {
      toast.success(`${mailbox.email} deleted from Stalwart.`);
      onDeleted();
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Delete ${mailbox.email}?`}
      description="This permanently removes the mailbox and its stored messages from Stalwart."
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose} disabled={mut.isPending}>
            Cancel
          </Button>
          <Button variant="danger-solid" loading={mut.isPending} onClick={() => mut.mutate()}>
            Delete mailbox
          </Button>
        </div>
      }
    >
      <div className="py-2">
        <label className="flex items-center gap-2 text-[12.5px] text-fg">
          <Checkbox checked={disconnect} onCheckedChange={setDisconnect} />
          <span>Also disconnect linked Collab / Support mailbox from PerfNext Desk</span>
        </label>
      </div>
    </Dialog>
  );
}
