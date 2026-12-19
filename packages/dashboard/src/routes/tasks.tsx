import { createFileRoute } from '@tanstack/react-router';
import { TasksPage } from '../pages/TasksPage';
import { parseTaskSearch } from '../lib/task-page';
export const Route = createFileRoute('/tasks')({ validateSearch: parseTaskSearch, component: TasksPage });
