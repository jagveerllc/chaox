using Chaox.Infrastructure.Http;
using Microsoft.Extensions.Options;

namespace Chaox.Api.Security;

public static class ServiceRequestSigningExtensions
{
    /// <summary>
    /// Signs the client's requests with <c>CallbackAuth:SharedSecret</c> (<see cref="ServiceRequestSigningHandler"/>).
    /// Call it after <c>AddPolicyHandler</c>, so retries are signed again.
    /// </summary>
    public static IHttpClientBuilder AddServiceRequestSigning(this IHttpClientBuilder builder) =>
        builder.AddHttpMessageHandler(services => new ServiceRequestSigningHandler(
            () => services.GetRequiredService<IOptions<CallbackAuthOptions>>().Value.SharedSecret,
            TimeProvider.System));
}
