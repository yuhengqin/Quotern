import { createFileRoute } from '@tanstack/react-router';
import { SubscriptionInsightsPage } from '../pages/SubscriptionInsightsPage';
export const Route = createFileRoute('/subscriptions')({ component: SubscriptionInsightsPage });
