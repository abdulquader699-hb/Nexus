"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button, Card, Input } from "@nexus/ui";
import { ApiClientError, nexusApi } from "@/lib/api";

export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = React.useState("");
  const [password, setPassword] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const [state, setState] = React.useState<"idle" | "loading" | "error">("idle");

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setState("loading");
    try {
      await nexusApi.signIn({ email: email.trim(), password });
      router.push("/app");
    } catch (err) {
      setState("error");
      if (err instanceof ApiClientError) {
        setError(err.message);
      } else {
        setError("Unable to reach authentication server.");
      }
    }
  }

  return (
    <div className="nexus-grid-bg flex min-h-screen items-center justify-center bg-[var(--nexus-bg)] px-4 py-12">
      <Card className="w-full max-w-md p-6 sm:p-8">
        <div className="mb-6">
          <Link
            href="/"
            className="font-[family-name:var(--font-space-grotesk)] text-sm font-semibold tracking-wider text-[var(--nexus-intelligence)]"
          >
            NEXUS
          </Link>
          <h1 className="mt-2 text-2xl font-semibold text-[var(--nexus-text)]">Sign in</h1>
          <p className="mt-1 text-sm text-[var(--nexus-muted-text)]">
            Access your workspaces, projects, and platform settings.
          </p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4" noValidate>
          <div>
            <label
              htmlFor="login-email"
              className="mb-1.5 block text-sm font-medium text-[var(--nexus-text)]"
            >
              Email
            </label>
            <Input
              id="login-email"
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              hasError={Boolean(error)}
            />
          </div>

          <div>
            <label
              htmlFor="login-password"
              className="mb-1.5 block text-sm font-medium text-[var(--nexus-text)]"
            >
              Password
            </label>
            <Input
              id="login-password"
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
              hasError={Boolean(error)}
            />
          </div>

          {error ? (
            <div
              role="alert"
              className="rounded-[var(--nexus-radius-md)] border border-[var(--nexus-error)]/40 bg-[var(--nexus-error)]/10 px-3 py-2 text-sm text-[var(--nexus-error)]"
            >
              {error}
            </div>
          ) : null}

          <Button type="submit" state={state} className="w-full">
            {state === "loading" ? "Signing in..." : "Sign in"}
          </Button>
        </form>

        <p className="mt-6 text-center text-sm text-[var(--nexus-muted-text)]">
          Need an account?{" "}
          <Link
            href="/register"
            className="font-medium text-[var(--nexus-accent)] hover:underline"
          >
            Create one
          </Link>
        </p>
      </Card>
    </div>
  );
}
