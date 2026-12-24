import React from 'react';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { reportClientError } from '../../services/clientErrors';

interface ErrorBoundaryProps {
  /** Name shown in the fallback and sent with the report. */
  name: string;
  children?: React.ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    const withStack = Object.assign(new Error(error.message), {
      stack: `${error.stack ?? ''}${info.componentStack ?? ''}`,
    });
    reportClientError(withStack, 'boundary', this.props.name);
  }

  private reset = () => this.setState({ error: null });

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <Banner
        status="error"
        title={`Falha em ${this.props.name}`}
        description={error.message.slice(0, 200) || 'Erro inesperado.'}
        endContent={<Button label="Tentar de novo" size="sm" onClick={this.reset} />}
      />
    );
  }
}

/** Wraps a component with a stable boundary; call outside render. */
export function withErrorBoundary<P extends object>(
  Component: React.ComponentType<P>,
  name: string
): React.FC<P> {
  const Wrapped: React.FC<P> = (props) => (
    <ErrorBoundary name={name}>
      <Component {...props} />
    </ErrorBoundary>
  );
  Wrapped.displayName = `WithErrorBoundary(${name})`;
  return Wrapped;
}
