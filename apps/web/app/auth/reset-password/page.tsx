'use client';

import { Suspense, useState } from 'react';
import { useForm } from 'react-hook-form';
import { authFormResolver } from '@/lib/auth-validation';
import { Loader2 } from 'lucide-react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { toast } from 'sonner';
import {
  resetPasswordRequestSchema,
  resetPasswordSchema,
  type ResetPasswordRequestInput,
  type ResetPasswordInput,
} from '@grabit/shared';
import { buildAuthRoute, resolveSafeReturnToFromSearch } from '@/lib/auth-return';
import { apiUrl } from '@/lib/api-url';
import { getFrontendOrigin } from '@/lib/frontend-origin';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { PasswordInput } from '@/components/auth/password-input';
import { getVisibleCopy } from '@/lib/i18n/visible-copy';
import { getClientLocale } from '@/lib/i18n/client-copy';
import {
  Form,
  FormField,
  FormItem,
  FormLabel,
  FormControl,
  FormDescription,
  FormMessage,
} from '@/components/ui/form';

export default function ResetPasswordPage() {
  return (
    <Suspense fallback={null}>
      <ResetPasswordInner />
    </Suspense>
  );
}

function ResetPasswordInner() {
  const searchParams = useSearchParams();
  const token = searchParams.get('token') ?? '';
  const returnTo = resolveSafeReturnToFromSearch(searchParams.toString());

  if (token !== '') {
    return <ConfirmView key={token} token={token} returnTo={returnTo} />;
  }
  return <RequestView returnTo={returnTo} />;
}

function RequestView({ returnTo }: { returnTo: string | null }) {
  const locale = getClientLocale();
  const copy = getVisibleCopy(locale).resetPassword;
  const [sentEmail, setSentEmail] = useState('');
  const [requestError, setRequestError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);

  const form = useForm<ResetPasswordRequestInput>({
    resolver: authFormResolver(resetPasswordRequestSchema, locale),
    defaultValues: { email: '' },
    mode: 'onBlur',
    reValidateMode: 'onChange',
  });

  async function onSubmit(data: ResetPasswordRequestInput) {
    setRequestError(null);
    setIsLoading(true);
    try {
      const response = await fetch(apiUrl('/api/v1/auth/password-reset/request'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ ...data, frontendOrigin: getFrontendOrigin(), locale, ...(returnTo ? { returnTo } : {}) }),
      });
      if (!response.ok) {
        setRequestError(response.status === 429 ? copy.tooManyRequests : copy.requestFailed);
        return;
      }
      setSentEmail(data.email);
    } catch {
      setRequestError(copy.requestFailed);
    } finally {
      setIsLoading(false);
    }
  }

  if (sentEmail) {
    return (
      <main className="flex flex-1 items-center justify-center px-4 py-12">
        <div className="w-full max-w-[400px] space-y-6">
          <div className="space-y-3">
            <h1 className="text-heading font-semibold text-gray-900">
              {copy.sentTitle}
            </h1>
            <p className="text-base text-gray-700">
              {copy.sentBody.replace('{email}', sentEmail)}
            </p>
            <p className="text-sm text-gray-700">{copy.signInHelp}</p>
          </div>

          <Button asChild size="lg" className="w-full">
            <Link href={buildAuthRoute('/auth', locale, { returnTo })}>{copy.backToLogin}</Link>
          </Button>
          <Button variant="outline" className="w-full" onClick={() => setSentEmail('')}>{copy.requestAgain}</Button>
        </div>
      </main>
    );
  }

  return (
    <main className="flex flex-1 items-center justify-center px-4 py-12">
      <div className="w-full max-w-[400px] space-y-6">
        <div className="space-y-3">
          <h1 className="text-heading font-semibold text-gray-900">{copy.requestTitle}</h1>
          <p className="text-base text-gray-700">
            {copy.requestBody}
          </p>
        </div>

        <Form {...form}>
          <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
            <FormField
              control={form.control}
              name="email"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>{copy.email}</FormLabel>
                  <FormControl>
                    <Input
                      type="email"
                      placeholder={copy.emailPlaceholder}
                      autoComplete="email"
                      {...field}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />

            {requestError && <p role="alert" className="text-sm text-error">{requestError}</p>}
            <Button
              type="submit"
              size="lg"
              className="w-full"
              disabled={isLoading}
            >
              {isLoading ? (
                <>
                  <Loader2 className="h-5 w-5 animate-spin" />
                  {copy.sending}
                </>
              ) : (
                requestError ? copy.requestAgain : copy.requestCta
              )}
            </Button>
          </form>
        </Form>

        <div className="text-center">
          <Link
            href={buildAuthRoute('/auth', locale, { returnTo })}
            className="text-caption text-gray-500 hover:text-primary"
          >
            {copy.backToLogin}
          </Link>
        </div>
      </div>
    </main>
  );
}

function ConfirmView({ token, returnTo }: { token: string; returnTo: string | null }) {
  const router = useRouter();
  const locale = getClientLocale();
  const copy = getVisibleCopy(locale).resetPassword;
  const [isLoading, setIsLoading] = useState(false);
  const [tokenError, setTokenError] = useState(false);

  const form = useForm<ResetPasswordInput>({
    resolver: authFormResolver(resetPasswordSchema, locale),
    defaultValues: { token, newPassword: '', newPasswordConfirm: '' },
    mode: 'onBlur',
    reValidateMode: 'onChange',
  });

  async function onSubmit(data: ResetPasswordInput) {
    setIsLoading(true);
    try {
      const res = await fetch(apiUrl('/api/v1/auth/password-reset/confirm'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(data),
      });

      if (res.ok) {
        toast.success(copy.successToast);
        router.push(buildAuthRoute('/auth', locale, { returnTo }));
        return;
      }

      if (res.status === 401) {
        setTokenError(true);
        return;
      }

      let message = getVisibleCopy(locale).commonErrors.default;
      if (res.status === 429) {
        message = copy.tooManyRequests;
      }
      try {
        const errorData = (await res.json()) as { message?: string };
        if (res.status === 400 && errorData.message) {
          message = errorData.message;
        }
      } catch {
        // ignore JSON parse errors
      }
      toast.error(message);
    } catch {
      toast.error(getVisibleCopy(locale).commonErrors.default);
    } finally {
      setIsLoading(false);
    }
  }

  if (tokenError) {
    return (
      <main className="flex flex-1 items-center justify-center px-4 py-12">
        <div className="w-full max-w-[400px] space-y-6">
          <div className="space-y-3">
            <h1 className="text-heading font-semibold text-gray-900">
              {copy.invalidTitle}
            </h1>
            <p className="text-base text-gray-700">
              {copy.invalidBody}
            </p>
          </div>
          <Button asChild size="lg" className="w-full">
            <Link href={buildAuthRoute('/auth/reset-password', locale, { returnTo })}>{copy.requestAgain}</Link>
          </Button>
          <div className="text-center">
            <Link
              href={buildAuthRoute('/auth', locale, { returnTo })}
              className="text-caption text-gray-500 hover:text-primary"
            >
              {copy.backToLogin}
            </Link>
          </div>
        </div>
      </main>
    );
  }

  return (
    <main className="flex flex-1 items-center justify-center px-4 py-12">
      <div className="w-full max-w-[400px] space-y-6">
        <div className="space-y-3">
          <h1 className="text-heading font-semibold text-gray-900">{copy.confirmTitle}</h1>
          <p className="text-base text-gray-700">
            {copy.confirmBody}
          </p>
        </div>

        <Form {...form}>
          <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
            <FormField
              control={form.control}
              name="newPassword"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>
                    {copy.newPassword} <span className="text-error">*</span>
                  </FormLabel>
                  <FormControl>
                    <PasswordInput showLabel={getVisibleCopy(locale).auth.navigation.showPassword} hideLabel={getVisibleCopy(locale).auth.navigation.hidePassword}
                      placeholder={copy.newPasswordPlaceholder}
                      autoComplete="new-password"
                      {...field}
                    />
                  </FormControl>
                  <FormDescription>{copy.passwordRule}</FormDescription>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="newPasswordConfirm"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>
                    {copy.newPasswordConfirm} <span className="text-error">*</span>
                  </FormLabel>
                  <FormControl>
                    <PasswordInput showLabel={getVisibleCopy(locale).auth.navigation.showPassword} hideLabel={getVisibleCopy(locale).auth.navigation.hidePassword}
                      placeholder={copy.newPasswordConfirmPlaceholder}
                      autoComplete="new-password"
                      {...field}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />

            <Button
              type="submit"
              size="lg"
              className="w-full"
              disabled={isLoading}
            >
              {isLoading ? (
                <>
                  <Loader2 className="h-5 w-5 animate-spin" />
                  {copy.changing}
                </>
              ) : (
                copy.changeCta
              )}
            </Button>
          </form>
        </Form>

        <div className="text-center">
          <Link
            href={buildAuthRoute('/auth', locale, { returnTo })}
            className="text-caption text-gray-500 hover:text-primary"
          >
            {copy.backToLogin}
          </Link>
        </div>
      </div>
    </main>
  );
}
