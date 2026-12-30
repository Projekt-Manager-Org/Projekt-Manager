import { expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { LoginForm } from '../LoginForm';

it('#1558: links to the licence notices, in a new tab so that typed input stays', () => {
  render(<LoginForm />);

  const link = screen.getByRole('link', { name: 'Lizenzen' });
  expect(link).toHaveAttribute('href', '/licenses.txt');
  expect(link).toHaveAttribute('target', '_blank');
});
