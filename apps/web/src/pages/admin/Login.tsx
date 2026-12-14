import { useQuery } from "@tanstack/react-query";
import { KeyRoundIcon, Loader2Icon } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { ApiError, api, type AuthConfig } from "@/lib/api";

const MESSAGES: Record<string, string> = {
  forbidden: "Your account is not allowed to manage roomcast. Ask an administrator to add you to an allowed group.",
  groups_overage:
    "Your sign-in did not include your groups (you are in too many). Ask the administrator to send only the groups assigned to the application.",
  expired: "The sign-in took too long. Try again.",
  sso: "Single sign-on failed. Try again.",
  invalid_credentials: "Wrong email or password.",
  rate_limited: "Too many attempts. Wait a minute.",
};

export function LoginPage() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const cfg = useQuery({ queryKey: ["auth-config"], queryFn: () => api<AuthConfig>("/api/auth/config") });
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(params.get("error") ?? "");
  const next = params.get("next")?.startsWith("/admin") ? params.get("next")! : "/admin";
  const refused = error === "forbidden" || error === "groups_overage";
  const signedOut = params.has("signed_out");
  // SSO is the only way in: go straight to the identity provider, except after a sign-out or an error.
  const autoSso = Boolean(cfg.data?.oidc && !cfg.data.local && !error && !signedOut);
  useEffect(() => {
    if (autoSso) location.assign("/api/auth/oidc/start");
  }, [autoSso]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api("/api/auth/login", { method: "POST", json: { email, password } });
      navigate(next, { replace: true });
    } catch (err) {
      setError(err instanceof ApiError ? err.code : "unknown");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-dvh items-center justify-center bg-muted/40 p-4">
      <Card className="w-full max-w-sm">
        <CardHeader className="items-center text-center">
          <img src="/icon.svg" alt="" className="mx-auto mb-1 size-10" />
          <CardTitle className="text-lg">Sign in to roomcast</CardTitle>
          <CardDescription>Manage machines, links and viewers.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{MESSAGES[error] ?? "Sign-in failed."}</AlertDescription>
            </Alert>
          )}
          {signedOut && !error && (
            <Alert>
              <AlertDescription>You are signed out.</AlertDescription>
            </Alert>
          )}
          {cfg.data?.oidc && (
            <Button
              size="lg"
              className="w-full"
              disabled={autoSso}
              nativeButton={false}
              render={<a href={refused ? "/api/auth/oidc/start?prompt=select_account" : "/api/auth/oidc/start"} />}
            >
              {autoSso ? <Loader2Icon className="animate-spin" /> : <KeyRoundIcon />}
              {refused ? "Use a different account" : cfg.data.oidcLabel}
            </Button>
          )}
          {cfg.data?.oidc && cfg.data.local && <Separator />}
          {cfg.data?.local && (
            <form onSubmit={submit} className="flex flex-col gap-3">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="email">Email</Label>
                <Input id="email" type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="password">Password</Label>
                <Input
                  id="password"
                  type="password"
                  autoComplete="current-password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </div>
              <Button type="submit" size="lg" variant={cfg.data.oidc ? "outline" : "default"} disabled={busy} className="w-full">
                {busy && <Loader2Icon className="animate-spin" />}
                Sign in
              </Button>
            </form>
          )}
          {cfg.data && !cfg.data.local && !cfg.data.oidc && (
            <p className="text-center text-sm text-muted-foreground">
              No sign-in method is configured. Set ADMIN_EMAIL and ADMIN_PASSWORD or the OIDC settings on the server.
            </p>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
