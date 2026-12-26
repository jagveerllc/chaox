using System.ClientModel;
using System.ClientModel.Primitives;
using System.Net;
using System.Text;
using Anthropic.Exceptions;
using Chaox.Application.Ai;
using Chaox.Infrastructure.Ai;
using FluentAssertions;
using Xunit;

namespace Chaox.Api.IntegrationTests.Ai;

/// <summary>What the provider SDKs throw, sorted into the kinds of failure people are told.</summary>
public class AiProviderErrorsTests
{
    private static readonly AiProviderErrors Errors = new();

    [Theory]
    [InlineData(HttpStatusCode.TooManyRequests, AiProviderFailure.Quota)]
    [InlineData(HttpStatusCode.Unauthorized, AiProviderFailure.Authentication)]
    [InlineData(HttpStatusCode.Forbidden, AiProviderFailure.Authentication)]
    [InlineData(HttpStatusCode.NotFound, AiProviderFailure.Model)]
    [InlineData(HttpStatusCode.ServiceUnavailable, AiProviderFailure.Unavailable)]
    [InlineData(HttpStatusCode.BadRequest, AiProviderFailure.Other)]
    public void HttpStatuses(HttpStatusCode status, AiProviderFailure expected) =>
        Errors.Classify(new HttpRequestException("failed", null, status)).Should().Be(expected);

    [Fact]
    public void GoogleGenAi_ByItsStatusName_ThenItsCode()
    {
        Errors.Classify(new Google.GenAI.ClientError("Resource has been exhausted", 429, "RESOURCE_EXHAUSTED", null!))
            .Should().Be(AiProviderFailure.Quota);
        // Gemini answers a bad key with 400 INVALID_ARGUMENT, API_KEY_INVALID.
        Errors.Classify(new Google.GenAI.ClientError("API key not valid. Please pass a valid API key.", 400, "INVALID_ARGUMENT", null!))
            .Should().Be(AiProviderFailure.Authentication);
        Errors.Classify(new Google.GenAI.ClientError("Function declaration model field is not supported", 400, "INVALID_ARGUMENT", null!))
            .Should().Be(AiProviderFailure.Other, "an unrecognised 400 is other, whatever its words say about a model");
        // The status name wins over the code, and over the words.
        Errors.Classify(new Google.GenAI.ClientError("quota", 403, "PERMISSION_DENIED", null!)).Should().Be(AiProviderFailure.Authentication);
        Errors.Classify(new Google.GenAI.ClientError("models/x is not found", 404, "NOT_FOUND", null!)).Should().Be(AiProviderFailure.Model);
        Errors.Classify(new Google.GenAI.ServerError("overloaded", 503, "UNAVAILABLE", null!)).Should().Be(AiProviderFailure.Unavailable);
    }

    [Fact]
    public void Anthropic_ByItsExceptionType()
    {
        Errors.Classify(new AnthropicRateLimitException(new HttpRequestException()) { StatusCode = HttpStatusCode.TooManyRequests, ResponseBody = "" })
            .Should().Be(AiProviderFailure.Quota);
        Errors.Classify(new AnthropicUnauthorizedException(new HttpRequestException()) { StatusCode = HttpStatusCode.Unauthorized, ResponseBody = "" })
            .Should().Be(AiProviderFailure.Authentication);
        Errors.Classify(new AnthropicNotFoundException(new HttpRequestException()) { StatusCode = HttpStatusCode.NotFound, ResponseBody = "" })
            .Should().Be(AiProviderFailure.Model);
    }

    [Fact]
    public void Anthropic_ByItsErrorType_BeforeItsStatus()
    {
        Errors.Classify(new AnthropicBadRequestException(new HttpRequestException())
        {
            StatusCode = HttpStatusCode.BadRequest,
            ResponseBody = """{"type":"error","error":{"type":"billing_error","message":"Your credit balance is too low"}}"""
        }).Should().Be(AiProviderFailure.Quota);
        Errors.Classify(new AnthropicUnexpectedStatusCodeException(new HttpRequestException())
        {
            StatusCode = (HttpStatusCode)529,
            ResponseBody = """{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}"""
        }).Should().Be(AiProviderFailure.Unavailable);
        Errors.Classify(new AnthropicBadRequestException(new HttpRequestException())
        {
            StatusCode = HttpStatusCode.BadRequest,
            ResponseBody = """{"type":"error","error":{"type":"invalid_request_error","message":"model: Input should be a valid model"}}"""
        }).Should().Be(AiProviderFailure.Other);
    }

    [Theory]
    [InlineData(429, """{"error":{"message":"You exceeded your current quota","type":"insufficient_quota","code":"insufficient_quota"}}""", AiProviderFailure.Quota)]
    [InlineData(401, """{"error":{"message":"Incorrect API key provided","type":"invalid_request_error","code":"invalid_api_key"}}""", AiProviderFailure.Authentication)]
    [InlineData(404, """{"error":{"message":"The model `x` does not exist","type":"invalid_request_error","code":"model_not_found"}}""", AiProviderFailure.Model)]
    [InlineData(400, """{"error":{"message":"model_not_found","type":"invalid_request_error","code":"model_not_found"}}""", AiProviderFailure.Model)]
    [InlineData(400, """{"error":{"message":"Unsupported parameter: 'temperature' is not supported with this model.","type":"invalid_request_error","code":"unsupported_parameter"}}""", AiProviderFailure.Other)]
    [InlineData(400, """{"object":"error","message":"\"auto\" tool choice requires --enable-auto-tool-choice","type":"BadRequestError","code":400}""", AiProviderFailure.Other)]
    [InlineData(500, """{"error":{"message":"The server had an error","type":"server_error","code":null}}""", AiProviderFailure.Unavailable)]
    [InlineData(503, "not json", AiProviderFailure.Unavailable)]
    public void OpenAiCompatibleServers_ByTheirErrorBody_ThenTheirStatus(int status, string body, AiProviderFailure expected) =>
        Errors.Classify(new ClientResultException("failed", new FakeResponse(status, body))).Should().Be(expected);

    [Fact]
    public void WithoutAStatus_TheWordsDecide()
    {
        Errors.Classify(new ArgumentException("Failed to get application default credentials. Please ensure ..."))
            .Should().Be(AiProviderFailure.Authentication);
        Errors.Classify(new InvalidOperationException("The model `claude-x` does not exist")).Should().Be(AiProviderFailure.Model);
        Errors.Classify(new InvalidOperationException("temperature is not supported with this model")).Should().Be(AiProviderFailure.Other);
        Errors.Classify(new HttpRequestException("temperature is not supported with this model", null, HttpStatusCode.BadRequest))
            .Should().Be(AiProviderFailure.Other, "a response's status decides; its words don't");
        Errors.Classify(new InvalidOperationException("You exceeded your current quota")).Should().Be(AiProviderFailure.Quota);
        Errors.Classify(new HttpRequestException("Connection refused")).Should().Be(AiProviderFailure.Unavailable);
        Errors.Classify(new InvalidOperationException("boom")).Should().Be(AiProviderFailure.Other);
        Errors.Classify(new InvalidOperationException("wrapped", new HttpRequestException("x", null, HttpStatusCode.TooManyRequests)))
            .Should().Be(AiProviderFailure.Quota);
    }

    /// <summary>An HTTP response as System.ClientModel sees it: a status and a body.</summary>
    private sealed class FakeResponse(int status, string body) : PipelineResponse
    {
        private Stream? _stream = new MemoryStream(Encoding.UTF8.GetBytes(body));

        public override int Status => status;
        public override string ReasonPhrase => string.Empty;
        protected override PipelineResponseHeaders HeadersCore => throw new NotSupportedException();
        public override Stream? ContentStream { get => _stream; set => _stream = value; }
        public override BinaryData Content => BinaryData.FromString(body);
        public override BinaryData BufferContent(CancellationToken cancellationToken = default) => Content;
        public override ValueTask<BinaryData> BufferContentAsync(CancellationToken cancellationToken = default) => new(Content);
        public override void Dispose() => _stream?.Dispose();
    }

    [Fact]
    public void EveryKind_HasItsWireName_AndWordsForPeople()
    {
        foreach (var failure in Enum.GetValues<AiProviderFailure>())
        {
            failure.ToWire().Should().MatchRegex("^[a-z]+$");
            failure.Describe().Should().NotBeNullOrWhiteSpace();
        }
    }
}
