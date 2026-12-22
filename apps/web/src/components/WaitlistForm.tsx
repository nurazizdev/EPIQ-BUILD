"use client";

import { useState, type FormEvent } from "react";
import { CheckIcon } from "./icons";

// Netlify Forms: Netlify detects the form from the static copy in public/__forms.html at deploy time.
// This component posts to that file with the same field names, plus form-name.
const FORM_NAME = "waitlist";

type State = { kind: "idle" } | { kind: "sending" } | { kind: "done" } | { kind: "error"; message: string };

export function WaitlistForm() {
  const [state, setState] = useState<State>({ kind: "idle" });

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    data.set("form-name", FORM_NAME);
    setState({ kind: "sending" });
    try {
      const body = new URLSearchParams();
      for (const [k, v] of data.entries()) if (typeof v === "string") body.append(k, v);
      const res = await fetch("/__forms.html", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      form.reset();
      setState({ kind: "done" });
    } catch {
      setState({
        kind: "error",
        message: "That didn't go through. Please try again in a moment.",
      });
    }
  }

  if (state.kind === "done") {
    return (
      <div className="card form-success" role="status">
        <span className="icon-tone tone-good">
          <CheckIcon size={22} />
        </span>
        <div>
          <h3>You&apos;re on the list.</h3>
          <p>We&apos;ll email you when the first problems open. Nothing else.</p>
        </div>
      </div>
    );
  }

  return (
    <form className="form" name={FORM_NAME} method="POST" onSubmit={onSubmit}>
      <input type="hidden" name="form-name" value={FORM_NAME} />
      <p className="hp" aria-hidden="true">
        <label>
          Leave this empty <input name="bot-field" tabIndex={-1} autoComplete="off" />
        </label>
      </p>
      <label className="field">
        <span className="field-label">Work email</span>
        <input
          className="input"
          type="email"
          name="email"
          required
          autoComplete="email"
          placeholder="you@company.com"
        />
      </label>
      <fieldset className="segmented">
        <legend>I&apos;m joining as</legend>
        <label>
          <input type="radio" name="role" value="builder" defaultChecked /> A builder
        </label>
        <label>
          <input type="radio" name="role" value="company" /> A hiring team
        </label>
      </fieldset>
      <label className="field">
        <span className="field-label">
          Company or school <span className="soon">optional</span>
        </span>
        <input className="input" type="text" name="organization" autoComplete="organization" />
      </label>
      <button className="btn btn-primary" type="submit" disabled={state.kind === "sending"}>
        {state.kind === "sending" ? "Joining…" : "Join the waitlist"}
      </button>
      {state.kind === "error" ? (
        <p className="form-error" role="alert">
          {state.message}
        </p>
      ) : null}
      <p className="form-note">
        We use your email only to tell you when EPIQ BUILD opens. No newsletters, and we never share it.
      </p>
    </form>
  );
}
