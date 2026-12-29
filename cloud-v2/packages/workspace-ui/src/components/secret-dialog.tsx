import type { ReactNode } from "react";
import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { CopyButton } from "./common";

/**
 * A value shown only once (a new key, a website's client secret), in a modal over wherever the person was on
 * the page. Only Done closes it: no close button, no Escape, no click outside, so the one chance to copy it cannot
 * be lost by accident. `details` are what the value belongs to, such as the client ID it pairs with.
 *
 * The caller mounts it while it holds the value and drops the value on Done.
 */
export function SecretDialog({
  title,
  description,
  secret,
  secretLabel,
  copyLabel,
  details = [],
  onDone,
}: {
  title: ReactNode;
  description: ReactNode;
  secret: string;
  /** Names the value when `details` are shown beside it. */
  secretLabel?: string;
  copyLabel: string;
  details?: { label: string; value: string }[];
  onDone(): void;
}) {
  const code = "rounded-notice bg-surface block border p-3 font-mono text-xs break-all select-all";
  return (
    <Dialog open dismissible={false} onClose={() => {}} title={title} description={description} className="max-w-lg">
      <div className="space-y-5">
        {details.length > 0 ? (
          <dl className="grid gap-3 text-sm">
            {[...details, { label: secretLabel ?? "Secret", value: secret }].map(({ label, value }) => (
              <div key={label} className="grid gap-1.5">
                <dt className="font-semibold">{label}</dt>
                <dd>
                  <code className={code}>{value}</code>
                </dd>
              </div>
            ))}
          </dl>
        ) : (
          <code className={code}>{secret}</code>
        )}
        <div className="flex justify-end gap-2.5">
          <CopyButton text={secret} label={copyLabel} size="default" />
          <Button type="button" onClick={onDone}>
            Done
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

/** A new key's dialog, for the workspace's and the organization's keys alike. */
export function KeySecretDialog({ name, token, onDone }: { name: string; token: string; onDone(): void }) {
  return (
    <SecretDialog
      title="Copy your new key"
      description={
        <>
          <strong>{name}</strong> is ready. This key is shown only once and cannot be shown again. Store it somewhere
          safe before you close this dialog.
        </>
      }
      secret={token}
      copyLabel="Copy key"
      onDone={onDone}
    />
  );
}
