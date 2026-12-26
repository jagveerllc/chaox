using Chaox.Application.Runs.Llm;
using Xunit;

namespace Chaox.Application.Tests.Runs;

/// <summary>
/// <see cref="RunLlmCommandValidator"/> counts a prompt's and the system text's length in code points, as the runtime,
/// the run worker and the cloudrunner do, so whatever they let through reaches the model.
/// </summary>
public sealed class RunLlmCommandValidatorTests
{
    private const string Emoji = "\U0001F600"; // one code point, two UTF-16 units

    private static readonly RunLlmCommandValidator Validator = new();

    private static string Repeat(string text, int count) => string.Concat(Enumerable.Repeat(text, count));

    private static RunLlmCommand Command(string prompt, string? system = null) => new(Guid.NewGuid(), system, 10, null, [prompt]);

    [Fact]
    public void APromptOf32000Emoji_IsWithinTheLimit()
    {
        var prompt = Repeat(Emoji, RunLlmCommandValidator.MaxTextChars);
        Assert.Equal(2 * RunLlmCommandValidator.MaxTextChars, prompt.Length);

        Assert.True(Validator.Validate(Command(prompt, system: prompt)).IsValid);
    }

    [Fact]
    public void OneCodePointMore_IsNot()
    {
        var emoji = Repeat(Emoji, RunLlmCommandValidator.MaxTextChars + 1);
        var letters = new string('a', RunLlmCommandValidator.MaxTextChars + 1);

        var prompt = Validator.Validate(Command(emoji));
        Assert.False(prompt.IsValid);
        Assert.Contains("at most 32000 characters", prompt.Errors.Single().ErrorMessage);
        Assert.False(Validator.Validate(Command(letters)).IsValid);
        Assert.True(Validator.Validate(Command(letters[1..])).IsValid);
        var system = Validator.Validate(Command("x", system: emoji));
        Assert.Equal("System", system.Errors.Single().PropertyName);
    }

    [Fact]
    public void ASchema_IsAnObjectOfAtMost32KiB()
    {
        static RunLlmCommand WithSchema(string json) =>
            new(Guid.NewGuid(), null, 10, null, ["p"], System.Text.Json.JsonDocument.Parse(json).RootElement.Clone());

        Assert.True(Validator.Validate(new RunLlmCommand(Guid.NewGuid(), null, 10, null, ["p"])).IsValid);
        Assert.True(Validator.Validate(WithSchema("""{"type":"object","properties":{"a":{"type":"integer"}}}""")).IsValid);
        // At the cap as compact JSON, whatever whitespace it came with.
        var padding = RunLlmCommandValidator.MaxSchemaBytes - """{"d":""}""".Length;
        Assert.True(Validator.Validate(WithSchema($$"""{ "d" : "{{new string('x', padding)}}" }""")).IsValid);
        Assert.False(Validator.Validate(WithSchema($$"""{"d":"{{new string('x', padding + 1)}}"}""")).IsValid);
        var array = Validator.Validate(WithSchema("""["object"]"""));
        Assert.Equal("Schema", array.Errors.Single().PropertyName);
        Assert.False(Validator.Validate(WithSchema("\"object\"")).IsValid);
    }

    [Fact]
    public void CodePoints_CountsASurrogatePairOnce()
    {
        Assert.Equal(0, LlmText.CodePoints(""));
        Assert.Equal(3, LlmText.CodePoints("abc"));
        Assert.Equal(3, LlmText.CodePoints("a" + Emoji + "b"));
        Assert.Equal(2, LlmText.CodePoints(Emoji + "\U0001F680"));
        Assert.Equal(2, LlmText.CodePoints("\u00e9\u4e2d")); // é and 中: one UTF-16 unit each
        // Lone surrogates (strings built here: test data can't carry them) count one each, as U+FFFD would.
        Assert.Equal(3, LlmText.CodePoints("a" + '\ud800' + "b"));
        Assert.Equal(2, LlmText.CodePoints(new string(['\ude00', '\ud83d']))); // low before high: no pair
        Assert.Equal(2, LlmText.CodePoints("x" + '\ud83d')); // a high surrogate at the end
    }
}
