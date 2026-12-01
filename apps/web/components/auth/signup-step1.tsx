'use client';

import { useRef } from 'react';
import Link from 'next/link';
import { buildAuthRoute, resolveSafeReturnToFromSearch } from '@/lib/auth-return';
import { useForm } from 'react-hook-form';
import { useLocale } from 'next-intl';
import { authFormResolver } from '@/lib/auth-validation';
import {
  registerStep1Schema,
  type EmailAvailabilityResponse,
  type RegisterStep1Input,
} from '@grabit/shared';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Form,
  FormField,
  FormItem,
  FormLabel,
  FormControl,
  FormDescription,
  FormMessage,
} from '@/components/ui/form';
import { PasswordInput } from '@/components/auth/password-input';
import { getAuthLaunchCopy } from '@/components/auth/auth-launch-copy';
import { apiClient } from '@/lib/api-client';

interface SignupStep1Props {
  onComplete: (data: RegisterStep1Input) => void;
  defaultValues: RegisterStep1Input | null;
}

export function SignupStep1({ onComplete, defaultValues }: SignupStep1Props) {
  const authCopy = getAuthLaunchCopy(useLocale());
  const emailAvailabilityCacheRef = useRef<{
    email: string;
    available: boolean;
  } | null>(null);
  const form = useForm<RegisterStep1Input>({
    resolver: authFormResolver(registerStep1Schema, authCopy.locale),
    defaultValues: defaultValues ?? {
      email: '',
      password: '',
      passwordConfirm: '',
    },
    mode: 'onBlur',
    reValidateMode: 'onChange',
  });

  function clearAvailabilityError() {
    if (form.getFieldState('email').error?.type === 'availability') {
      form.clearErrors('email');
    }
  }

  async function checkEmailAvailability(email: string): Promise<boolean> {
    const normalizedEmail = email.trim().toLowerCase();
    if (!normalizedEmail) return false;

    const cached = emailAvailabilityCacheRef.current;
    if (cached?.email === normalizedEmail) {
      if (!cached.available) {
        form.setError('email', {
          type: 'availability',
          message: authCopy.form.emailUnavailable,
        });
      } else {
        clearAvailabilityError();
      }

      return cached.available;
    }

    try {
      const result = await apiClient.get<EmailAvailabilityResponse>(
        `/api/v1/auth/email-availability?email=${encodeURIComponent(normalizedEmail)}`,
        { showErrorToast: false },
      );

      emailAvailabilityCacheRef.current = {
        email: normalizedEmail,
        available: result.available,
      };

      if (form.getValues('email').trim().toLowerCase() !== normalizedEmail) {
        return true;
      }

      if (!result.available) {
        form.setError('email', {
          type: 'availability',
          message: authCopy.form.emailUnavailable,
        });
        return false;
      }

      clearAvailabilityError();
      return true;
    } catch {
      return true;
    }
  }

  async function onSubmit(data: RegisterStep1Input) {
    const available = await checkEmailAvailability(data.email);
    if (!available) return;

    onComplete(data);
  }

  return (
    <Form {...form}>
      <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
        <FormField
          control={form.control}
          name="email"
          render={({ field, fieldState }) => (
            <FormItem>
              <FormLabel>
                {authCopy.form.email} <span className="text-error">*</span>
              </FormLabel>
              <FormControl>
                <Input
                  type="email"
                  placeholder={authCopy.form.emailPlaceholder}
                  autoComplete="email"
                  {...field}
                  onChange={(event) => {
                    field.onChange(event);
                    clearAvailabilityError();
                  }}
                  onBlur={async () => {
                    field.onBlur();
                    const isEmailValid = await form.trigger('email');
                    if (isEmailValid) {
                      await checkEmailAvailability(form.getValues('email'));
                    }
                  }}
                />
              </FormControl>
              <FormMessage />
              {fieldState.error?.type === 'availability' && (
                <div className="space-y-1 text-sm text-gray-700">
                  <p>{authCopy.form.emailUnavailableHelp}</p>
                  <Link className="inline-block text-primary underline underline-offset-4" href={buildAuthRoute('/auth/reset-password', authCopy.locale, {
                    returnTo: resolveSafeReturnToFromSearch(window.location.search),
                  })}>{authCopy.form.forgotPassword}</Link>
                </div>
              )}
            </FormItem>
          )}
        />

        <FormField
          control={form.control}
          name="password"
          render={({ field }) => (
            <FormItem>
              <FormLabel>
                {authCopy.form.password} <span className="text-error">*</span>
              </FormLabel>
              <FormControl>
                <PasswordInput showLabel={authCopy.navigation.showPassword} hideLabel={authCopy.navigation.hidePassword}
                  placeholder={authCopy.form.passwordPlaceholder}
                  autoComplete="new-password"
                  {...field}
                />
              </FormControl>
              <FormDescription>{authCopy.form.passwordDescription}</FormDescription>
              <FormMessage />
            </FormItem>
          )}
        />

        <FormField
          control={form.control}
          name="passwordConfirm"
          render={({ field }) => (
            <FormItem>
              <FormLabel>
                {authCopy.form.passwordConfirm} <span className="text-error">*</span>
              </FormLabel>
              <FormControl>
                <PasswordInput showLabel={authCopy.navigation.showPassword} hideLabel={authCopy.navigation.hidePassword}
                  placeholder={authCopy.form.passwordConfirmPlaceholder}
                  autoComplete="new-password"
                  {...field}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />

        <div className="pt-2">
          <Button type="submit" size="lg" className="w-full">
            {authCopy.form.nextButton}
          </Button>
        </div>
      </form>
    </Form>
  );
}
