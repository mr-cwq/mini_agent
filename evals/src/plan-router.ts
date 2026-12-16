import type {
  LLMProvider,
  ProviderEvent,
  ProviderRequest,
} from "@mini-agent/core";

/** One marker-routed child provider. */
export interface PlanNodeRoute {
  marker: string;
  provider: LLMProvider;
}

/**
 * Routes a child Run to its scripted provider by a marker in the prompt and
 * records first-contact order. Subclasses may add accounting around a stream,
 * such as overlap measurement.
 */
export class PlanNodeRouter<Route extends PlanNodeRoute = PlanNodeRoute>
  implements LLMProvider
{
  readonly name: string = "plan-node-router";
  readonly prompts: string[] = [];
  protected readonly routes: Route[];

  constructor(routes: Route[]) {
    this.routes = routes;
  }

  async *stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
    const route = this.route(request);
    // One node may ask its model several times; order is first contact only.
    if (!this.prompts.includes(route.marker)) {
      this.prompts.push(route.marker);
    }
    try {
      await this.beforeStream(route, request);
      yield* route.provider.stream(request);
    } finally {
      this.afterStream(route);
    }
  }

  protected route(request: ProviderRequest): Route {
    const context = JSON.stringify(request.messages);
    const route = this.routes.find(({ marker }) => context.includes(marker));
    if (!route) {
      throw new Error("No route matched a plan node prompt.");
    }
    return route;
  }

  protected beforeStream(
    _route: Route,
    _request: ProviderRequest,
  ): Promise<void> | void {}

  protected afterStream(_route: Route): void {}
}
