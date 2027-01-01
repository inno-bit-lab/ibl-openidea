/** The project's cookie jar: the cookies kept between requests, with a way to delete them. */
import { useEffect, useRef, useState } from "react";
import { formatTimestamp } from "@/platform/dateFormat";
import { useTx } from "@/platform/i18n";
import { call, commands, type HttpCookie } from "@/platform/ipc";
import { Dialog, EmptyState, IconButton, T } from "@/ui";
import styles from "./HttpClient.module.css";

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function CookiesDialog({ onClose }: { onClose: () => void }) {
  const tx = useTx();
  const [cookies, setCookies] = useState<HttpCookie[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let alive = true;
    const show = (list: HttpCookie[]) => {
      if (alive) setCookies(list);
    };
    call(commands.httpCookies()).then(show, (e: unknown) => {
      if (alive) setError(errorText(e));
    });
    return () => {
      alive = false;
    };
  }, []);
  const remove = async (c: HttpCookie) => {
    try {
      await call(commands.httpCookieDelete(c.name, c.domain, c.path));
    } catch (e) {
      return setError(errorText(e));
    }
    setError(null);
    setCookies((list) => list?.filter((x) => x !== c) ?? null);
    // The button that had the focus is gone with its row.
    box.current?.focus();
  };
  const clear = async () => {
    try {
      await call(commands.httpCookiesClear());
    } catch (e) {
      return setError(errorText(e));
    }
    setError(null);
    setCookies([]);
    box.current?.focus();
  };
  return (
    <Dialog
      open
      title="Cookies"
      onClose={onClose}
      width={760}
      buttons={[
        { label: "Close", role: "default", onClick: onClose },
        { label: "Clear All", disabled: !cookies?.length, onClick: () => void clear() },
      ]}
    >
      <div ref={box} className={styles.cookies} tabIndex={-1}>
        {error && (
          <div className={styles.statusError} role="alert">
            {tx(error)}
          </div>
        )}
        {cookies?.length === 0 && <EmptyState title="No cookies" />}
        {!!cookies?.length && (
          <table className={styles.cookieTable} aria-label={tx("Cookies")}>
            <thead>
              <tr>
                <th className={styles.cookieName}>
                  <T>Name</T>
                </th>
                <th>
                  <T>Value</T>
                </th>
                <th className={styles.cookieDomain}>
                  <T>Domain</T>
                </th>
                <th className={styles.cookiePath}>
                  <T>Path</T>
                </th>
                <th className={styles.cookieExpires}>
                  <T>Expires</T>
                </th>
                <th className={styles.cookieDelete} />
              </tr>
            </thead>
            <tbody>
              {cookies.map((c) => {
                const domain = c.hostOnly ? c.domain : `.${c.domain}`;
                const expires = c.expiresMs == null ? tx("Session") : formatTimestamp(c.expiresMs);
                return (
                  <tr key={`${c.domain}\n${c.path}\n${c.name}`}>
                    <td title={c.name}>{c.name}</td>
                    <td title={c.value}>{c.value}</td>
                    <td title={domain}>{domain}</td>
                    <td title={c.path}>{c.path}</td>
                    <td title={expires}>{expires}</td>
                    <td>
                      <IconButton
                        icon="close"
                        size="small"
                        title={tx`Delete ${c.name}`}
                        className={styles.cookieDeleteButton}
                        onClick={() => void remove(c)}
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </Dialog>
  );
}
