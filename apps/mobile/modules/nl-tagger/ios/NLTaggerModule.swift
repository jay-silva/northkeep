import ExpoModulesCore
import NaturalLanguage

public class NLTaggerModule: Module {
  public func definition() -> ModuleDefinition {
    Name("NlTagger")

    AsyncFunction("tagNames") { (text: String) -> [[String: String]] in
      if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        return []
      }

      let tagger = NLTagger(tagSchemes: [.nameType])
      tagger.string = text
      let opts: NLTagger.Options = [.omitPunctuation, .omitWhitespace, .joinNames]

      var out: [[String: String]] = []
      tagger.enumerateTags(
        in: text.startIndex..<text.endIndex,
        unit: .word,
        scheme: .nameType,
        options: opts
      ) { tag, range in
        if let tag = tag {
          var kind: String? = nil
          switch tag {
          case .personalName: kind = "person"
          case .placeName: kind = "location"
          case .organizationName: kind = "org"
          default: break
          }
          if let k = kind {
            out.append(["text": String(text[range]), "kind": k])
          }
        }
        return true
      }
      return out
    }
  }
}
